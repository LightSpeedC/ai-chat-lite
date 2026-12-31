/*
 * 走っているプロセスの一覧を取る。
 *
 * 【なぜ分けたか】
 * 取り方は 3 通りあり、どれが使えるかは走らせている処理系と OS で変わる。
 * chat.mjs に混ぜると、待受けを選ぶ規則と取り方が同じ場所に並んでしまう。
 *
 * 【Windows では 2 段】
 *   1. Windows の API を直に呼ぶ (bun は bun:ffi、node は koffi。18〜24 ms)
 *   2. PowerShell を起こす (523 ms)
 *
 * **1 は非公開の仕組みに乗っている。**PEB (プロセスの内部構造)の並びは
 * マイクロソフトが公開しておらず、Windows の版が変わると位置がずれうる。
 * ずれたら黙って次の段へ落ちる。waiters は「止めてよい待受けを名指しする」
 * 道具なので、**誤って数えるより遅いほうがよい。**
 *
 * Mac ・ Linux では ps を使う (PowerShell が無い)。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { URL_ENV } from './chat-place.mjs';

const TH32CS_SNAPPROCESS = 0x02;
const PROCESS_QUERY_INFORMATION = 0x0400;
const PROCESS_VM_READ = 0x0010;

/** PROCESSENTRY32W の大きさ。44 ＋ 520 を 8 バイト境界へ丸めた値 */
const ENTRY_SIZE = 568;

/** 1601-01-01 から 1970-01-01 までの 100 ナノ秒の数 */
const FILETIME_EPOCH_DIFF = 116444736000000000n;

/** いま走っているのが bun か */
const isBun = typeof globalThis.Bun !== 'undefined';

/**
 * FILETIME を JST の `yyyy-MM-dd HH:mm:ss` に直す。
 *
 * **書式は Get-CimInstance に揃える** (ハイフン区切り・ミリ秒なし)。
 * 揃えないと、PowerShell へ落ちたときに並べ替えが食い違う。
 */
export function filetimeToJst(ticks) {
	if (ticks < FILETIME_EPOCH_DIFF) return '';
	const utcMs = Number((ticks - FILETIME_EPOCH_DIFF) / 10000n);
	const jst = new Date(utcMs + 9 * 60 * 60 * 1000);

	const p = (n, w = 2) => String(n).padStart(w, '0');
	return (
		`${jst.getUTCFullYear()}-${p(jst.getUTCMonth() + 1)}-${p(jst.getUTCDate())} ` +
		`${p(jst.getUTCHours())}:${p(jst.getUTCMinutes())}:${p(jst.getUTCSeconds())}`
	);
}

/*
 * 読む位置。どれも非公開の並び (64 ビット)。
 *
 * PEB → ProcessParameters → CommandLine・Environment と辿る。Environment の大きさは
 * ずっと後ろにあるので、コマンドラインとは別に読む。
 */
const PEB_PARAMS = 0x20;
const PARAMS_COMMAND_LINE = 0x70;
const PARAMS_ENVIRONMENT = 0x80;
const PARAMS_ENVIRONMENT_SIZE = 0x3f0;

/** 環境の並びの上限 (1 MB)。超えたら、位置がずれて別の値を読んだとみなす */
const ENVIRONMENT_MAX = 1024 * 1024;

/**
 * Windows の API を、処理系の違いを消した形で持つ。
 *
 * @typedef {object} WinApi
 * @property {(pid: number) => any} open 読み取りだけできる形で開く。開けなければ偽
 * @property {(handle: any) => void} close
 * @property {(handle: any) => Buffer | null} basicInfo PROCESS_BASIC_INFORMATION (48 バイト)
 * @property {(handle: any, address: bigint, size: number) => Buffer | null} read
 * @property {(handle: any) => string} createdAt
 * @property {(visit: (pid: number, ppid: number, name: string) => void) => boolean} walk 全部のプロセスを回る
 */

/** bun:ffi で API を開く。使えなければ null @returns {Promise<WinApi | null>} */
async function openByBunFfi() {
	if (!isBun) return null;

	let dlopen, FFIType, ptr;
	try {
		/*
		 * 名前を組み立ててから渡す。
		 *
		 * bun:ffi は bun にしかないので、node の型定義には無い。直に書くと
		 * tsc が「そんなモジュールは無い」と言う (検査は node の型で走る)。
		 * **実行時に解ければよい**ものなので、検査の目から外す。
		 */
		const mod = 'bun' + ':ffi';
		({ dlopen, FFIType, ptr } = await import(mod));
	} catch {
		return null;
	}

	try {
		const k32 = dlopen('kernel32.dll', {
			CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
			Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
			Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
			OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
			ReadProcessMemory: {
				args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr],
				returns: FFIType.i32,
			},
			GetProcessTimes: {
				args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
			CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
		}).symbols;
		const ntdll = dlopen('ntdll.dll', {
			NtQueryInformationProcess: {
				args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
				returns: FFIType.i32,
			},
		}).symbols;

		return {
			open: (pid) => k32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid),
			close: (handle) => void k32.CloseHandle(handle),
			basicInfo(handle) {
				const info = new ArrayBuffer(48);
				const len = new ArrayBuffer(4);
				return ntdll.NtQueryInformationProcess(handle, 0, ptr(info), 48, ptr(len)) === 0 ? Buffer.from(info) : null;
			},
			read(handle, address, size) {
				const out = new ArrayBuffer(size);
				const got = new ArrayBuffer(8);
				return k32.ReadProcessMemory(handle, Number(address), ptr(out), BigInt(size), ptr(got)) ? Buffer.from(out) : null;
			},
			createdAt(handle) {
				const times = new ArrayBuffer(32);
				const ok = k32.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24));
				return ok ? filetimeToJst(new DataView(times).getBigUint64(0, true)) : '';
			},
			walk(visit) {
				const snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
				if (!snap) return false;

				const buf = new ArrayBuffer(ENTRY_SIZE);
				const view = new DataView(buf);
				view.setUint32(0, ENTRY_SIZE, true);
				let ok = k32.Process32FirstW(snap, ptr(buf));
				while (ok) {
					let name = '';
					for (let i = 44; i < ENTRY_SIZE; i += 2) {
						const c = view.getUint16(i, true);
						if (c === 0) break;
						name += String.fromCharCode(c);
					}
					visit(view.getUint32(8, true), view.getUint32(32, true), name);
					view.setUint32(0, ENTRY_SIZE, true);
					ok = k32.Process32NextW(snap, ptr(buf));
				}
				k32.CloseHandle(snap);
				return true;
			},
		};
	} catch {
		return null;
	}
}

/** koffi で API を開く (node 用)。使えなければ null @returns {Promise<WinApi | null>} */
async function openByKoffi() {
	if (isBun) return null;

	let koffi;
	try {
		({ default: koffi } = await import('koffi'));
	} catch {
		return null;
	}

	try {
		const k32 = koffi.load('kernel32.dll');
		const ntdll = koffi.load('ntdll.dll');

		const PROCESSENTRY32W = koffi.struct('PROCESSENTRY32W', {
			dwSize: 'uint32',
			cntUsage: 'uint32',
			th32ProcessID: 'uint32',
			th32DefaultHeapID: 'uintptr',
			th32ModuleID: 'uint32',
			cntThreads: 'uint32',
			th32ParentProcessID: 'uint32',
			pcPriClassBase: 'int32',
			dwFlags: 'uint32',
			szExeFile: koffi.array('uint16', 260),
		});

		const CreateToolhelp32Snapshot = k32.func('void *CreateToolhelp32Snapshot(uint32 flags, uint32 pid)');
		const Process32FirstW = k32.func('int Process32FirstW(void *snap, _Inout_ PROCESSENTRY32W *entry)');
		const Process32NextW = k32.func('int Process32NextW(void *snap, _Inout_ PROCESSENTRY32W *entry)');
		const OpenProcess = k32.func('void *OpenProcess(uint32 access, int inherit, uint32 pid)');
		const ReadProcessMemory = k32.func(
			'int ReadProcessMemory(void *proc, void *addr, _Out_ void *buf, size_t size, _Out_ size_t *read)'
		);
		const GetProcessTimes = k32.func(
			'int GetProcessTimes(void *proc, _Out_ void *creation, _Out_ void *exit, _Out_ void *kernel, _Out_ void *user)'
		);
		const CloseHandle = k32.func('int CloseHandle(void *handle)');
		const NtQueryInformationProcess = ntdll.func(
			'int NtQueryInformationProcess(void *proc, uint32 kind, _Out_ void *info, uint32 len, _Out_ uint32 *out)'
		);

		return {
			open: (pid) => OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid),
			close: (handle) => void CloseHandle(handle),
			basicInfo(handle) {
				const info = Buffer.alloc(48);
				return NtQueryInformationProcess(handle, 0, info, 48, [0]) === 0 ? info : null;
			},
			read(handle, address, size) {
				const buf = Buffer.alloc(size);
				return ReadProcessMemory(handle, koffi.as(address, 'void *'), buf, size, [0n]) ? buf : null;
			},
			createdAt(handle) {
				const creation = Buffer.alloc(8);
				const other = Buffer.alloc(8);
				return GetProcessTimes(handle, creation, other, other, other) ? filetimeToJst(creation.readBigUInt64LE(0)) : '';
			},
			walk(visit) {
				const snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
				if (!snap) return false;

				const entry = { dwSize: koffi.sizeof(PROCESSENTRY32W) };
				let ok = Process32FirstW(snap, entry);
				while (ok) {
					let name = '';
					for (const c of entry.szExeFile) {
						if (c === 0) break;
						name += String.fromCharCode(c);
					}
					visit(entry.th32ProcessID, entry.th32ParentProcessID, name);
					entry.dwSize = koffi.sizeof(PROCESSENTRY32W);
					ok = Process32NextW(snap, entry);
				}
				CloseHandle(snap);
				return true;
			},
		};
	} catch {
		return null;
	}
}

/**
 * 開いた API。1 度だけ開いて使い回す。
 *
 * 開き直すと koffi が同じ名前の構造体を断り、2 回目の一覧が PowerShell へ落ちていた
 * (unwait は止めたあとで数え直すので、いつも踏んでいた)。
 *
 * @type {Promise<WinApi | null> | null}
 */
let opened = null;
function winApi() {
	opened ??= process.platform === 'win32' ? openByBunFfi().then((api) => api ?? openByKoffi()) : Promise.resolve(null);
	return opened;
}

/** ProcessParameters の番地を返す。辿れなければ null */
function paramsOf(api, handle) {
	const peb = api.basicInfo(handle)?.readBigUInt64LE(8) ?? 0n;
	if (peb === 0n) return null;
	const params = api.read(handle, peb, 0x30)?.readBigUInt64LE(PEB_PARAMS) ?? 0n;
	return params === 0n ? null : params;
}

/** コマンドラインを読む。読めなければ null */
function commandLineOf(api, handle) {
	const params = paramsOf(api, handle);
	const head = params === null ? null : api.read(handle, params, 0x80);
	if (!head) return null;
	const length = head.readUInt16LE(PARAMS_COMMAND_LINE);
	const address = head.readBigUInt64LE(PARAMS_COMMAND_LINE + 8);
	if (length === 0 || address === 0n) return null;
	return api.read(handle, address, length)?.toString('utf16le') ?? null;
}

/** API を直に呼んで一覧を取る。取れなければ null */
async function listByApi() {
	const api = await winApi();
	if (!api) return null;

	try {
		const rows = [];
		const walked = api.walk((pid, ppid, name) => {
			const handle = api.open(pid);
			if (!handle) return;
			try {
				const cmd = commandLineOf(api, handle);
				if (cmd) rows.push({ pid, ppid, name, cmd, at: api.createdAt(handle) });
			} finally {
				api.close(handle);
			}
		});
		return walked && rows.length > 0 ? rows : null;
	} catch {
		return null;
	}
}

/**
 * 環境の並び (UTF-16 の `名前=値\0` が続き、空の項目で終わる) から AICHAT_URL を探す。
 *
 * 形が合わなければ undefined (読めなかった) を返す。位置がずれて別の所を読んだとき、
 * 「変数が無い」と言い切らないため。ほかの変数の値は、どこにも残さない。
 *
 * @param {Buffer} block
 * @returns {string | null | undefined} null は変数が無い
 */
export function findEnvUrl(block) {
	if (block.length % 2 !== 0) return undefined;

	let found = null;
	let from = 0;
	for (let at = 0; at < block.length; at += 2) {
		if (block.readUInt16LE(at) !== 0) continue;
		if (at === from) return from === 0 ? undefined : found;
		const item = block.toString('utf16le', from, at);
		// 先頭の = は、ドライブごとの現在のフォルダ (=C:=C:\…)。名前の区切りは 2 文字目から探す
		const eq = item.indexOf('=', 1);
		if (eq < 0) return undefined;
		if (found === null && item.slice(0, eq).toUpperCase() === URL_ENV) found = item.slice(eq + 1);
		from = at + 2;
	}
	return undefined;
}

/**
 * そのプロセスの環境変数 AICHAT_URL を読む (i261230-02)。
 *
 * 接続先を引数で渡さない待受けは、これを読まないと、どこを見ているか分からない。
 * 呼ぶのは待受けと決まったものだけにする。ほかのアプリの環境変数には秘密の値がある。
 *
 * @param {number} pid
 * @returns {Promise<string | null | undefined>} null は変数が無い、undefined は読めない
 */
export async function envUrlOf(pid) {
	if (process.platform === 'linux') {
		try {
			const items = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
			return items.find((s) => s.startsWith(`${URL_ENV}=`))?.slice(URL_ENV.length + 1) ?? null;
		} catch {
			return undefined;
		}
	}

	const api = await winApi();
	if (!api) return undefined;
	try {
		const handle = api.open(pid);
		if (!handle) return undefined;
		try {
			const params = paramsOf(api, handle);
			if (params === null) return undefined;
			const address = api.read(handle, params + BigInt(PARAMS_ENVIRONMENT), 8)?.readBigUInt64LE(0) ?? 0n;
			const size = api.read(handle, params + BigInt(PARAMS_ENVIRONMENT_SIZE), 8)?.readBigUInt64LE(0) ?? 0n;
			if (address === 0n || size === 0n || size > BigInt(ENVIRONMENT_MAX)) return undefined;
			const block = api.read(handle, address, Number(size));
			return block ? findEnvUrl(block) : undefined;
		} finally {
			api.close(handle);
		}
	} catch {
		return undefined;
	}
}

/**
 * PowerShell で一覧を取る。**最後の砦**。
 *
 * 絞り込みは呼ぶ側で行う。PowerShell に渡す式に ID を入れないので、
 * 子プロセス自身が数に混ざらない。
 */
export function listByPowerShell() {
	/*
	 * 式そのものに wait という並びを置かない。
	 *
	 * 置くと、この PowerShell 自身のコマンドラインが条件に当たり、数えている
	 * プロセスが数に入る。2 つに割って繋げば、子のコマンドラインには
	 * ('* wa' + 'it *') としか残らない。
	 *
	 * 前後に空白を要求するのは waiters に当てないため。wait の直後が e なので
	 * ' wait ' には当たらない。
	 */
	const script =
		'Get-CimInstance Win32_Process | ' +
		"Where-Object { $_.CommandLine -and $_.CommandLine -like ('* wa' + 'it *') } | " +
		'ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; ' +
		"cmd = $_.CommandLine; at = $_.CreationDate.ToString('yyyy-MM-dd HH:mm:ss') } } | " +
		'ConvertTo-Json -Compress -Depth 3';

	const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
	});
	if (run.status !== 0) {
		throw new Error((run.stderr ?? '').trim() || 'powershell.exe が動きませんでした');
	}

	const text = (run.stdout ?? '').trim();
	if (!text) return [];

	// 1 件のときオブジェクト、複数のとき配列で返る
	const parsed = JSON.parse(text);
	return Array.isArray(parsed) ? parsed : [parsed];
}

/** ps で一覧を取る \(Mac ・ Linux\) */
export function listByPs() {
	const run = spawnSync('ps', ['-eo', 'pid=,ppid=,lstart=,comm=,args='], { encoding: 'utf8' });
	if (run.status !== 0) throw new Error('ps が動きませんでした');

	const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	const rows = [];
	for (const line of (run.stdout ?? '').split('\n')) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 8) continue;
		const [pid, ppid, , mon, day, time, year, name, ...rest] = parts;
		// 並べ替えに使うので、文字列のまま時系列になる形へ直す
		const month = String(months.indexOf(mon) + 1).padStart(2, '0');
		const at = `${year}-${month}-${String(day).padStart(2, '0')} ${time}`;
		const cmd = rest.join(' ');
		if (cmd.includes('wait')) rows.push({ pid: Number(pid), ppid: Number(ppid), name, cmd, at });
	}
	return rows;
}

/**
 * 一覧を取る。使える手のうち、いちばん速いものから試す。
 *
 * @returns {Promise<{pid:number, ppid:number, name:string, cmd:string, at:string}[]>}
 */
export async function listProcesses() {
	if (process.platform !== 'win32') return listByPs();

	// 1. API を直に呼ぶ  2. PowerShell
	return (await listByApi()) ?? listByPowerShell();
}
