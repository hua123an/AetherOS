import { describe, it, expect, beforeEach, vi } from "vitest";
import { SupabaseClient } from "./supabase-client";

// Mock localStorage for Node environment
const mockStorage: Record<string, string> = {};
(globalThis as any).localStorage = {
	getItem: (key: string) => mockStorage[key] ?? null,
	setItem: (key: string, val: string) => {
		mockStorage[key] = String(val);
	},
	removeItem: (key: string) => {
		delete mockStorage[key];
	},
	clear: () => {
		for (const k of Object.keys(mockStorage)) {
			delete mockStorage[k];
		}
	},
};

describe("SupabaseClient", () => {
	let client: SupabaseClient;

	beforeEach(() => {
		localStorage.clear();
		vi.restoreAllMocks();
		client = new SupabaseClient();
	});

	it("initializes with default project when no settings in localStorage", () => {
		expect(client.isConfigured()).toBe(true);
		expect(client.getConfig().url).toBe("https://ibohdnslftdpvixwaxkd.supabase.co");
		expect(client.getUser()).toBeNull();
		expect(client.getSession()).toBeNull();
	});

	it("saves and loads configuration properly", () => {
		client.saveConfig({
			url: "https://myproject.supabase.co/",
			anonKey: "my-anon-key-123",
		});

		expect(client.isConfigured()).toBe(true);
		expect(client.getConfig().url).toBe("https://myproject.supabase.co");
		expect(client.getConfig().anonKey).toBe("my-anon-key-123");

		// New instance should read from localStorage
		const anotherClient = new SupabaseClient();
		expect(anotherClient.isConfigured()).toBe(true);
		expect(anotherClient.getConfig().url).toBe("https://myproject.supabase.co");
	});

	it("signs in successfully with email and password", async () => {
		client.saveConfig({
			url: "https://mock.supabase.co",
			anonKey: "mock-key",
		});

		const mockUser = {
			id: "usr_123",
			email: "user@example.com",
			user_metadata: { nickname: "TestUser", avatar_emoji: "🚀" },
		};

		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				access_token: "token_abc",
				refresh_token: "refresh_xyz",
				expires_in: 3600,
				user: mockUser,
			}),
		} as any);

		const result = await client.signIn("user@example.com", "password123");

		expect(result.error).toBeUndefined();
		expect(result.user?.id).toBe("usr_123");
		expect(client.getUser()?.email).toBe("user@example.com");
		expect(client.getSession()?.access_token).toBe("token_abc");
	});

	it("handles login failure gracefully", async () => {
		client.saveConfig({
			url: "https://mock.supabase.co",
			anonKey: "mock-key",
		});

		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			json: async () => ({
				error: "invalid_grant",
				error_description: "Invalid login credentials",
			}),
		} as any);

		const result = await client.signIn("user@example.com", "wrongpass");
		expect(result.error).toBe("Invalid login credentials");
		expect(client.getUser()).toBeNull();
	});

	it("signs out cleanly and removes session", async () => {
		client.saveConfig({
			url: "https://mock.supabase.co",
			anonKey: "mock-key",
		});

		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				access_token: "token_abc",
				refresh_token: "refresh_xyz",
				user: { id: "usr_123", email: "user@example.com" },
			}),
		} as any);

		await client.signIn("user@example.com", "password123");
		expect(client.getUser()).not.toBeNull();

		await client.signOut();
		expect(client.getUser()).toBeNull();
		expect(client.getSession()).toBeNull();
	});

	it("generates correct OAuth URLs for GitHub and Google", () => {
		const githubUrl = client.getOAuthUrl("github", "http://localhost:5179/");
		expect(githubUrl).toContain("provider=github");
		expect(githubUrl).toContain("redirect_to=http%3A%2F%2Flocalhost%3A5179%2F");

		const googleUrl = client.getOAuthUrl("google", "http://localhost:5179/");
		expect(googleUrl).toContain("provider=google");
		expect(googleUrl).toContain("redirect_to=http%3A%2F%2Flocalhost%3A5179%2F");
	});

	it("handles OAuth callback from URL hash properly", async () => {
		const mockUser = {
			id: "usr_oauth",
			email: "oauth@example.com",
			user_metadata: { user_name: "github_dev", avatar_emoji: "🐙" },
		};

		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => mockUser,
		} as any);

		const state = new URL(client.getOAuthUrl("github", "http://localhost:5179/")).searchParams.get("state");
		const fakeHash = `#access_token=oauth_token_123&refresh_token=oauth_refresh_456&expires_in=3600&token_type=bearer&state=${state}`;
		const res = await client.handleOAuthCallbackFromHash(fakeHash);

		expect(res?.user?.id).toBe("usr_oauth");
		expect(client.getUser()?.email).toBe("oauth@example.com");
		expect(client.getSession()?.access_token).toBe("oauth_token_123");
	});
});

describe("Supabase authentication races", () => {
  let client: SupabaseClient;
  const response = (data: unknown) => ({ ok: true, json: async () => data }) as Response;
  const session = { access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600, user: { id: "user-1", email: "one@example.com" } };
  beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); client = new SupabaseClient(); });
  it("late password login cannot resurrect after sign-out", async () => {
    let resolve!: (r: Response) => void;
    globalThis.fetch = vi.fn(() => new Promise<Response>((r) => { resolve = r; }));
    const login = client.signIn("one@example.com", "password");
    await client.signOut(); resolve(response(session));
    expect((await login).error).toBeDefined(); expect(client.getSession()).toBeNull();
  });
  it("48 refresh callers share one request and late refresh cannot resurrect", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(response(session)); await client.signIn("one@example.com", "password");
    let resolve!: (r: Response) => void;
    const fetcher = vi.fn((url: any) => String(url).includes("refresh_token") ? new Promise<Response>((r) => { resolve = r; }) : Promise.resolve(response({})));
    globalThis.fetch = fetcher;
    const pending = Array.from({length:48}, () => client.refreshSession()); expect(fetcher).toHaveBeenCalledTimes(1);
    await client.signOut(); resolve(response(session));
    expect((await Promise.all(pending)).every((r) => r === null)).toBe(true); expect(client.getSession()).toBeNull();
  });
  it("OAuth rejects unsolicited, wrong-state and repeated callbacks", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(response(session.user));
    expect((await client.handleOAuthCallbackFromHash("#access_token=x&state=unknown"))?.error).toBeDefined();
    const state = new URL(client.getOAuthUrl("github", "http://localhost:5179/")).searchParams.get("state");
    expect((await client.handleOAuthCallbackFromHash("#access_token=x&state=wrong"))?.error).toBeDefined();
    const hash = `#access_token=x&refresh_token=r&state=${state}`;
    expect((await client.handleOAuthCallbackFromHash(hash))?.user?.id).toBe("user-1");
    expect((await client.handleOAuthCallbackFromHash(hash))?.error).toBeDefined();
  });
  it("late OAuth response cannot resurrect after sign-out", async () => {
    const state = new URL(client.getOAuthUrl("google", "http://localhost:5179/")).searchParams.get("state");
    let resolve!: (r: Response) => void;
    globalThis.fetch = vi.fn(() => new Promise<Response>((r) => { resolve = r; }));
    const pending = client.handleOAuthCallbackFromHash(`#access_token=x&state=${state}`);
    await client.signOut(); resolve(response(session.user));
    expect((await pending)?.error).toBeDefined(); expect(client.getSession()).toBeNull();
  });
});
