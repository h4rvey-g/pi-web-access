import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const moduleUrl = new URL("../openai-search.ts", import.meta.url).href;
const routingUrl = new URL("../gemini-search.ts", import.meta.url).href;
const gateway = "https://gateway.example/v1";
const chatgptToken = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url")}.signature`;

for (const scenario of [
	{ name: "custom HTTPS gateway", endpoint: `${gateway}/responses` },
	{ name: "custom provider, port and prefix", model: { provider: "gateway", baseUrl: "https://gateway.example:8443/team/v1/?version=1" }, endpoint: "https://gateway.example:8443/team/v1/responses?version=1" },
	{ name: "existing Responses suffix", model: { baseUrl: `${gateway}/responses/` }, endpoint: `${gateway}/responses` },
	{ name: "root gateway URL", model: { baseUrl: "https://gateway.example" }, endpoint: `${gateway}/responses` },
	{ name: "auth-resolved gateway", model: { baseUrl: "https://api.openai.com/v1" }, authBaseUrl: "https://gateway.example/v2", endpoint: "https://gateway.example/v2/responses" },
	{ name: "ChatGPT-shaped gateway key", key: chatgptToken, endpoint: `${gateway}/responses` },
	{ name: "insecure configured endpoint", model: { baseUrl: "http://gateway.example/v1" }, blocked: true },
	{ name: "insecure auth-resolved endpoint", authBaseUrl: "http://gateway.example/v1", blocked: true },
	{ name: "unsupported API", model: { api: "openai-completions" }, blocked: true },
	{ name: "failed authentication", auth: { ok: false, error: "denied" }, blocked: true },
]) {
	test(`current-model hosted search: ${scenario.name}`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-current-model-search-"));
		try {
			await writeFile(join(dir, "web-search.json"), JSON.stringify({
				searchRouting: { providers: ["openai"], useCurrentModel: true, fallbackOn: ["unsupported"] },
				openaiSearchModel: "must-not-override-current-model",
			}));
			const child = spawnSync(process.execPath, ["--input-type=module"], {
				encoding: "utf8",
				timeout: 15_000,
				env: { ...process.env, PI_CODING_AGENT_DIR: dir, OPENAI_API_KEY: "" },
				input: `
					const scenario = ${JSON.stringify(scenario)};
					const requests = [];
					const model = { provider: "openai", api: "openai-responses", id: "gpt-6.1-sol", baseUrl: ${JSON.stringify(gateway)}, ...scenario.model };
					const ctx = { model, modelRegistry: {
						getAll() { throw new Error("Must not select an independent search model"); },
						getApiKeyAndHeaders: async (selected) => {
							if (selected !== model) throw new Error("Must authenticate the current model");
							return { ok: true, apiKey: scenario.key ?? "gateway-test-key", headers: { "X-Gateway": "preserved" }, baseUrl: scenario.authBaseUrl, ...scenario.auth };
						},
					} };
					globalThis.fetch = async (url, init) => {
						requests.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(init.body) });
						return Response.json({ output: [
							{ type: "web_search_call" },
							{ type: "message", content: [{ type: "output_text", text: "Hosted answer" }] },
						] });
					};
					const { search } = await import(${JSON.stringify(routingUrl)});
					const { searchWithCurrentModelOpenAI } = await import(${JSON.stringify(moduleUrl)});
					let result, error;
					try {
						result = scenario.blocked
							? await searchWithCurrentModelOpenAI("private query", {}, ctx)
							: await search("private query", { extensionContext: ctx });
					} catch (err) { error = err.message; }
					console.log(JSON.stringify({ result, error, requests }));
				`,
			});
			assert.equal(child.status, 0, child.stderr || String(child.error));
			const output = JSON.parse(child.stdout.trim());
			if (scenario.blocked) {
				assert.match(output.error, /eligible|HTTPS|authentication failed/);
				assert.deepEqual(output.requests, []);
			} else {
				assert.equal(output.error, undefined);
				assert.equal(output.result.provider, "openai");
				assert.equal(output.result.answer, "Hosted answer");
				assert.equal(output.requests.length, 1);
				const request = output.requests[0];
				assert.equal(request.url, scenario.endpoint);
				assert.equal(request.body.model, "gpt-6.1-sol");
				assert.deepEqual(request.body.tools, [{ type: "web_search" }]);
				assert.equal(request.body.tool_choice, "required");
				assert.equal(request.headers.authorization, `Bearer ${scenario.key ?? "gateway-test-key"}`);
				assert.equal(request.headers["x-gateway"], "preserved");
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}
