import { contextBridge, ipcRenderer } from "electron";

type Handler = (payload: any) => void;
const subscribe = (channel: string, handler: Handler): (() => void) => {
	const wrapped = (_event: Electron.IpcRendererEvent, message: { channel: string; payload: unknown }) => {
		if (message.channel === channel) handler(message.payload);
	};
	ipcRenderer.on("aether:event", wrapped);
	ipcRenderer.send("aether:listen", channel);
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		ipcRenderer.removeListener("aether:event", wrapped);
		ipcRenderer.send("aether:unlisten", channel);
	};
};

contextBridge.exposeInMainWorld("aether", {
	isNative: true,
	platform: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
	invoke: (channel: string, args?: unknown) => ipcRenderer.invoke("aether:invoke", channel, args),
	onConversationEvent: (handler: Handler) => subscribe("aether:conversation-event", handler),
	onRefreshData: (handler: Handler) => subscribe("aether:refresh-data", handler),
	onSpeechEvent: (handler: Handler) => subscribe("aether:speech-event", handler),
	onDaemonRestartDeferred: (handler: Handler) => subscribe("aether:daemon-restart-deferred", handler),
	onDaemonStatus: (handler: Handler) => subscribe("aether:daemon-status", handler),
	onNavigate: (handler: (view: string, extra?: unknown) => void) => subscribe("aether:navigate", (payload) => handler(payload?.view, payload?.extra)),
	onSelectConversation: (handler: (instanceId: string) => void) => subscribe("aether:select-conversation", (payload) => handler(typeof payload === "string" ? payload : payload?.instanceId)),
	emitSelectConversation: (instanceId: string) => ipcRenderer.send("aether:emit", "aether:select-conversation", { instanceId }),
	onNewConversation: (handler: Handler) => subscribe("aether:new-conversation", handler),
	onComposerPrefill: (handler: Handler) => subscribe("aether:composer-prefill", handler),
	onSendMessage: (handler: Handler) => subscribe("aether:send-message", handler),
	onAutoPilotEvent: (handler: Handler) => subscribe("aether:autopilot-event", handler),
	onRuntimeUpdateProgress: (handler: Handler) => subscribe("aether:runtime-update-progress", handler),
	onOAuthCallback: (handler: Handler) => subscribe("aether:oauth-callback", handler),
	onIslandState: (handler: Handler) => subscribe("aether:island-state", handler),
	onPetState: (handler: Handler) => subscribe("aether:pet-state", handler),
	onThemeSync: (handler: Handler) => subscribe("aether:theme-sync", handler),
});
