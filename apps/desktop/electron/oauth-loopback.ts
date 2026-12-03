import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

const origin = "http://127.0.0.1:5179";
let active: Server | undefined;

export async function listenForOAuthCallback(state: string, onHash: (hash: string) => void): Promise<void> {
	if (!/^[A-Za-z0-9_-]{16,256}$/.test(state)) throw new Error("Invalid OAuth state");
	if (active) throw new Error("An OAuth callback is already pending");
	const nonce = randomUUID();
	let accepted = false;
	const receiver = createServer(async (request, response) => {
		response.setHeader("Cache-Control", "no-store");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`);
		if (request.headers.host !== "127.0.0.1:5179") {
			response.writeHead(400).end();
			return;
		}
		if (request.method === "GET" && request.url === "/") {
			response.setHeader("Content-Type", "text/html; charset=utf-8");
			response.end(`<!doctype html><meta charset="utf-8"><title>AetherOS 登录</title><p id="status">正在返回 AetherOS…</p><script nonce="${nonce}">const hash=location.hash;history.replaceState(null,"","/");fetch("/callback",{method:"POST",headers:{"X-Aether-OAuth":"${nonce}"},body:hash}).then(r=>{document.getElementById("status").textContent=r.ok?"已返回 AetherOS，可以关闭此页面。":"登录回调无效，请回到 AetherOS 重试。"}).catch(()=>{document.getElementById("status").textContent="无法连接 AetherOS。"});</script>`);
			return;
		}
		if (request.method !== "POST" || request.url !== "/callback" || request.headers.origin !== origin || request.headers["x-aether-oauth"] !== nonce) {
			response.writeHead(403).end();
			return;
		}
		try {
			let hash = "";
			for await (const chunk of request) {
				hash += String(chunk);
				if (hash.length > 16_384) { response.writeHead(413).end(); return; }
			}
			const params = new URLSearchParams(hash.replace(/^#/, ""));
			if (accepted || params.get("state") !== state || !params.get("access_token")) {
				response.writeHead(400).end();
				return;
			}
			accepted = true;
			onHash(hash);
			response.writeHead(204).end();
			receiver.close();
		} catch {
			if (!response.headersSent) response.writeHead(400).end();
		}
	});
	active = receiver;
	const expiry = setTimeout(() => receiver.close(), 5 * 60_000);
	expiry.unref();
	const clear = () => {
		clearTimeout(expiry);
		if (active === receiver) active = undefined;
	};
	receiver.once("close", clear);
	try {
		await new Promise<void>((resolve, reject) => {
			receiver.once("error", reject);
			receiver.listen(5179, "127.0.0.1", () => {
				receiver.off("error", reject);
				resolve();
			});
		});
	} catch (error) {
		clear();
		throw error;
	}
}
