import { execFileSync } from "node:child_process";

export function systemProxy(): string | undefined {
	if (process.platform !== "darwin") return undefined;
	try {
		const configuration = execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8", timeout: 1000 });
		if (!/HTTPSEnable\s*:\s*1\b/.test(configuration)) return undefined;
		const host = configuration.match(/HTTPSProxy\s*:\s*(\S+)/)?.[1];
		const port = configuration.match(/HTTPSPort\s*:\s*(\d+)/)?.[1];
		return host && port ? `http://${host}:${port}` : undefined;
	} catch { return undefined; }
}

