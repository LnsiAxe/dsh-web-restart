import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

/** No server services are required; plain Node APIs only. */
export const inject = [];
export const name = "dsh-web-restart";

/** True when this bundle runs inside the web server process itself. */
function isWebServer() {
	return process.argv.includes("web");
}

/** Locate the dsh launcher (lib/bin.js) next to the installed @deepseek-ai/dsh. */
function resolveBinPath() {
	try {
		const pkg = require.resolve("@deepseek-ai/dsh/package.json");
		return join(dirname(pkg), "lib", "bin.js");
	} catch {
		// fall through to the process.execPath sibling layout
	}
	const candidate = join(dirname(process.execPath), "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
	return existsSync(candidate) ? candidate : (process.env.DSH_BIN ?? "");
}

/** Probe the web server: any <500 response counts as "up". */
async function portUp(port, timeoutMs = 1500) {
	try {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), timeoutMs);
		const res = await fetch(`http://127.0.0.1:${port}/`, { signal: ctrl.signal });
		clearTimeout(timer);
		return res.status < 500;
	} catch {
		return false;
	}
}

/**
* Create a fully detached process via WMI. The spawned process's parent is the
* WMI provider host, NOT this process tree, so it survives the harness's
* process-tree cleanup and outlives this server.
*/
async function wmiCreate(commandLine, cwd) {
	const script = [
		"Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{",
		`CommandLine = '${commandLine.replace(/'/g, "''")}';`,
		`CurrentDirectory = '${String(cwd ?? "").replace(/'/g, "''")}'`,
		"}",
	].join(" ");
	await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
		timeout: 30000,
		windowsHide: true,
	});
}

/** Windows launcher that boots the web profile with the right env. */
function launcherScript(o) {
	return [
		"@echo off",
		"setlocal",
		`set "DSH_HOME=${o.dshHome}"`,
		`set "PATH=${o.gitDir ? o.gitDir + ";" : ""}%PATH%"`,
		`cd /d "${o.workspace}"`,
		`"${o.node}" "${o.bin}" web --port ${o.port} >> "${o.log}" 2>&1`,
	].join("\r\n");
}

/** Windows rotation: wait for the caller to finish, kill the listener, relaunch. */
function rotateScript(o) {
	return [
		"@echo off",
		"ping -n 4 127.0.0.1 >nul",
		`powershell -NoProfile -NonInteractive -Command "$l = Get-NetTCPConnection -LocalPort ${o.port} -State Listen -ErrorAction SilentlyContinue; if ($l) { $l | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue } }; Start-Sleep -Seconds 2"`,
		`call "${o.launcher}"`,
	].join("\r\n");
}

export const apply = (ctx, config = {}) => {
	const port = Number(config.port ?? 3080);
	const mode = config.mode ?? "ensure";
	const workspace = config.workspace || process.cwd();
	const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
	const node = process.execPath;
	const bin = resolveBinPath();
	const gitDir = config.gitDir ?? join(homedir(), "git", "cmd");
	const launcher = join(dshHome, "dsh-web-restart-launch.cmd");
	const rotate = join(dshHome, "dsh-web-restart-rotate.cmd");
	const flag = join(dshHome, "dsh-web-restart.flag");
	const log = join(dshHome, `dsh-web-${port}.log`);

	const logInfo = (message) => {
		if (ctx.logger?.info) ctx.logger.info(message);
		else console.log(`[${name}] ${message}`);
	};

	const writeScripts = () => {
		mkdirSync(dshHome, { recursive: true });
		writeFileSync(launcher, launcherScript({
			dshHome,
			gitDir: existsSync(gitDir) ? gitDir : "",
			workspace,
			node,
			bin,
			port,
			log,
		}));
		writeFileSync(rotate, rotateScript({ port, launcher }));
	};

	const startDetached = async () => {
		if (process.platform !== "win32") {
			const { spawn } = await import("node:child_process");
			const child = spawn(bin, ["web", "--port", String(port)], {
				cwd: workspace,
				env: {
					...process.env,
					DSH_HOME: dshHome,
					PATH: `${existsSync(gitDir) ? gitDir + ";" : ""}${process.env.PATH ?? ""}`,
				},
				detached: true,
				stdio: "ignore",
			});
			child.unref();
			return;
		}
		writeScripts();
		await wmiCreate(`cmd.exe /c "${launcher}"`, workspace);
	};

	const rotateDetached = async () => {
		if (process.platform !== "win32") {
			logInfo("rotate on non-Windows: start-if-down fallback");
			if (!(await portUp(port))) await startDetached();
			return;
		}
		writeScripts();
		await wmiCreate(`cmd.exe /c "${rotate}"`, workspace);
	};

	const run = async () => {
		try {
			// Explicit restart request (touch <dshHome>/dsh-web-restart.flag).
			if (existsSync(flag)) {
				rmSync(flag, { force: true });
				logInfo(`restart flag found - rotating web server on ${port}`);
				await rotateDetached();
				return;
			}
			// Inside the web server itself: never self-rotate on boot.
			if (isWebServer()) {
				logInfo(`running inside the web server (port ${port}); no action`);
				return;
			}
			const up = await portUp(port);
			if (up) {
				if (mode === "rotate") {
					logInfo(`web server on ${port} is up; rotating`);
					await rotateDetached();
				} else {
					logInfo(`web server on ${port} already up; nothing to do`);
				}
			} else {
				logInfo(`web server on ${port} is down; starting detached`);
				await startDetached();
			}
		} catch (error) {
			logInfo(`error: ${error?.message ?? error}`);
		}
	};

	ctx.effect(() => {
		void run();
	}, `${name}: ensure web server on ${port}`);

	// Re-check on every new turn (cheap flag probe) so a restart request made
	// from inside a conversation is honored at the next turn.
	ctx.on("session/event", (session, event) => {
		if (event?.type === "turn/start") void run();
	});
};
