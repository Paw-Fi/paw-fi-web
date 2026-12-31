// Sending a support ticket again completes the stored one instead of filing it
// twice (release audit S-B7). The real function runs against the whole shipped
// schema in-process; only the file storage is a stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hybridSupabase, runOnPostgres, session } from "./e2e-harness.mjs";
import { createUser, fullSchema } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const photo = (text) => ({ base64: btoa(text), fileName: "photo.png", contentType: "image/png" });
const REPORT = { type: "bug", message: "  The wallet total looks wrong  ", attachments: [photo("one")] };

async function world(t) {
  const db = await fullSchema(t);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const storage = { failing: false, files: [] };
  const supabase = hybridSupabase(db, {
    sessions: { ana, ben },
    script: (request) => (request.kind === "auth" ? undefined : runOnPostgres(db, request)),
  });
  let handler;
  await loadModule("support-ticket-create/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key" },
    stubs: {
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (callback) => { handler = callback; } },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => true },
      [SUPABASE_JS]: {
        createClient: (...args) => ({
          ...supabase.createClient(...args),
          storage: {
            from: () => ({
              upload: async (path) => {
                if (storage.failing) return { error: { message: "storage did not answer" } };
                storage.files.push(path);
                return { error: null };
              },
            }),
          },
        }),
      },
    },
  });
  const send = async (body, who = "ana") => {
    const response = await handler(new Request("https://example.invalid/support-ticket-create", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...session(who) },
      body: JSON.stringify(body),
    }));
    return { http: response.status, body: await response.json() };
  };
  const tickets = async () => (await db.query(`select ticket.message, count(file.id)::int as photos
    from public.support_tickets ticket left join public.support_ticket_attachments file on file.ticket_id = ticket.id
    group by ticket.id, ticket.message, ticket.created_at order by ticket.created_at`)).rows;
  return { db, storage, send, tickets };
}

const STORED = { message: "The wallet total looks wrong", photos: 1 };

test("sending again after the photos failed adds them to the ticket that is already stored", async (t) => {
  const { storage, send, tickets } = await world(t);
  storage.failing = true;
  assert.equal((await send(REPORT)).http, 500);
  storage.failing = false;
  const again = await send(REPORT);
  assert.deepEqual([again.http, again.body.success, again.body.status], [200, true, "open"]);
  assert.deepEqual(await tickets(), [STORED]);
});

test("sending again after a lost reply answers with the stored ticket", async (t) => {
  const { storage, send, tickets } = await world(t);
  const first = await send(REPORT);
  const again = await send(REPORT);
  assert.equal(first.http, 200);
  assert.deepEqual(again, first);
  assert.deepEqual(await tickets(), [STORED]);
  assert.equal(storage.files.length, 1, "the photo is not stored again");
});

test("what is not the same report gets a ticket of its own", async (t) => {
  const { db, send, tickets } = await world(t);
  const first = await send(REPORT);
  const others = [
    [{ ...REPORT, message: "The wallet total looks wrong again" }],
    [{ ...REPORT, type: "feedback" }],
    [{ ...REPORT, attachments: [photo("another one")] }],
    [REPORT, "ben"],
  ];
  const ids = new Set([first.body.ticketId]);
  for (const [body, who] of others) ids.add((await send(body, who)).body.ticketId);
  assert.equal(ids.size, 1 + others.length);

  // A ticket support has answered, or one from earlier, is not reopened.
  await db.query("update public.support_tickets set is_resolved = true, status = 'resolved'");
  ids.add((await send(REPORT)).body.ticketId);
  assert.equal(ids.size, 2 + others.length);
  await db.query("update public.support_tickets set created_at = created_at - interval '31 minutes'");
  ids.add((await send(REPORT)).body.ticketId);
  assert.equal(ids.size, 3 + others.length);
  assert.equal((await tickets()).length, 3 + others.length);
});

test("a whole report in four Chinese characters is a ticket, a shorter one is not", async (t) => {
  const { send, tickets } = await world(t);
  const refused = await send({ type: "bug", message: " 余额错 " });
  assert.equal(refused.http, 400);
  assert.equal((await send({ type: "bug", message: " 余额错误 " })).http, 200);
  assert.deepEqual(await tickets(), [{ message: "余额错误", photos: 0 }]);
});
