import { afterAll, describe, expect, it } from "vitest";
import { SchemaSandbox } from "@rail402.dev/bazaar";

describe("the schema validator", () => {
  const sandbox = new SchemaSandbox({ timeoutMs: 5_000 });
  afterAll(() => sandbox.close());

  it("refuses an asynchronous schema, whose validator would answer a promise", async () => {
    const schema = { $async: true, type: "object", required: ["input"] };
    expect(await sandbox.validate(schema, {})).toMatchObject({ ok: false, code: "bazaar_schema_invalid" });
  });

  it("judges a schema again when the worker ended under it, on a worker of its own", async () => {
    expect(await sandbox.warm()).toBe(true);
    const running = sandbox.validate({ type: "object" }, {});
    // What an earlier schema can cause: the worker ends by itself while this one waits.
    const { worker } = sandbox as unknown as { worker: { thread: { terminate(): Promise<number> } } };
    await worker.thread.terminate();
    expect(await running).toEqual({ ok: true });
  });
});
