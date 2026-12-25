// Reads of stored rows by import key.
//
// Semantic keys come from the database itself (readStoredSemanticKeys): its
// trigger computes the stored key, and any other copy of that computation
// disagrees with it on some scripts.
//
// Request keys are read with an `in` filter, which PostgREST takes in the
// request URL, and the Supabase API gateway rejects a long request line (HTTP
// 400 "Bad Request", or a reset connection). A client's key can be long and
// hold any characters, so keys are split by the size of the URL postgrest-js
// builds, not by count.
//
// PostgREST also returns at most `max_rows` rows per read (1000 here, and
// unknown in general), so each read is paged by `id` until every matching row
// is read: a truncated answer would under-count stored duplicates.

/** Longest URL a read may send: the gateway accepts a request line < 8 KB. */
export const IMPORT_KEY_LOOKUP_MAX_URL_CHARS = 6000;
/** Rows asked for per page; a lower server cap is handled by the count. */
export const IMPORT_KEY_LOOKUP_PAGE_SIZE = 1000;
const LOOKUP_CONCURRENCY = 4;
// Assumed when a client does not expose its URL: four times what this
// function's reads measure (host, select list, filters, paging: < 500).
const UNMEASURED_URL_CHARS = 2000;
// The longest `id=gt.` value a page can carry: a uuid.
const LONGEST_ID = "00000000-0000-0000-0000-000000000000";

export interface ImportKeyLookupAnswer<Row> {
  data: Row[] | null;
  error: unknown;
  count?: number | null;
}

/** A PostgREST read as postgrest-js builds it. */
export interface ImportKeyLookupQuery<Row> extends PromiseLike<
  ImportKeyLookupAnswer<Row>
> {
  gt(column: string, value: string): ImportKeyLookupQuery<Row>;
  order(
    column: string,
    options?: { ascending?: boolean },
  ): ImportKeyLookupQuery<Row>;
  limit(count: number): ImportKeyLookupQuery<Row>;
}

/**
 * Reads every stored row matching `keys`. `build(chunk, withCount)` returns
 * the read for one key list, selecting `id`, with `{ count: "exact" }` when
 * asked. Any failed or inconsistent read fails the whole lookup: a partial
 * answer would miss stored rows.
 */
export async function selectRowsByImportKeys<Row extends { id?: unknown }>(
  keys: readonly string[],
  build: (chunk: string[], withCount: boolean) => ImportKeyLookupQuery<Row>,
  maxUrlChars = IMPORT_KEY_LOOKUP_MAX_URL_CHARS,
): Promise<{ data: Row[]; error: unknown }> {
  if (keys.length === 0) return { data: [], error: null };
  const baseLength = pagedUrlLength(build([], true)) ?? UNMEASURED_URL_CHARS;
  const chunks = chunkImportKeysForInFilter(keys, maxUrlChars - baseLength);
  const rows: Row[] = [];
  for (let start = 0; start < chunks.length; start += LOOKUP_CONCURRENCY) {
    const answers = await Promise.all(
      chunks
        .slice(start, start + LOOKUP_CONCURRENCY)
        .map((chunk) => readAllPages(chunk, build)),
    );
    for (const answer of answers) {
      if (answer.error) return { data: [], error: answer.error };
      rows.push(...answer.data);
    }
  }
  return { data: rows, error: null };
}

/** The columns the expenses trigger builds `import_semantic_key` from. */
export interface ImportSemanticKeyRow {
  user_id: string | null;
  household_id: string | null;
  account_id: string | null;
  type: string;
  date: string;
  amount_cents: number;
  currency: string;
  category: string | null;
  raw_text: string | null;
  /** False: stored recurring templates are no stored copy of this row. */
  is_recurring?: boolean;
}

export interface StoredSemanticKey {
  key: string;
  /** Non-deleted expenses already stored with `key`. */
  stored: number;
}

/** A Supabase client's `rpc`, as far as this read needs it. */
export interface SemanticKeyRpcClient {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

/** Rows `expense_import_semantic_key_occurrences` takes per call. */
export const SEMANTIC_KEY_ROWS_PER_CALL = 500;

/**
 * What Moneko 6.0.3 on phones and in the background import saved as the
 * category of an expense whose file states none, guessed from words of its
 * text. Such a row is uncategorized now, and the category is part of the
 * semantic key: it is looked up under these too, or a file that overlaps an
 * earlier import would store those payments a second time. Mirrors Mobile's
 * preview (import_dedupe.dart).
 */
export const CATEGORIES_GUESSED_BY_6_0_3 = [
  "software tools",
  "licensing & fees",
] as const;

/** Who stores the rows, and the request keys they are stored under. */
export interface SemanticKeyScope {
  userId: string;
  requestKeys: readonly string[];
}

/**
 * The semantic key the database will store for each row, and how many
 * non-deleted expenses carry it, in row order. The database computes both
 * (`expense_import_semantic_key_occurrences`), so the lookup always matches
 * the key its trigger stores, in every script. Rows this request stored
 * (the user's rows under `requestKeys`) are left out of the count in the
 * same statement: they are its replays, not stored duplicates.
 *
 * Rows travel in the request body and are counted there: no URL or
 * `max_rows` limit. More rows than one call takes are asked in parts, each
 * with every request key. Never rejects; an incomplete or malformed answer
 * is an error, since a partial answer would miss stored rows.
 */
export async function readStoredSemanticKeys(
  client: SemanticKeyRpcClient,
  rows: readonly ImportSemanticKeyRow[],
  scope: SemanticKeyScope,
): Promise<{ data: StoredSemanticKey[]; error: unknown }> {
  const keys: StoredSemanticKey[] = [];
  for (
    let start = 0;
    start < rows.length;
    start += SEMANTIC_KEY_ROWS_PER_CALL
  ) {
    const part = rows.slice(start, start + SEMANTIC_KEY_ROWS_PER_CALL);
    const answer = await readSemanticKeyPart(client, part, scope);
    if (answer.error) return { data: [], error: answer.error };
    keys.push(...answer.data);
  }
  return { data: keys, error: null };
}

async function readSemanticKeyPart(
  client: SemanticKeyRpcClient,
  rows: readonly ImportSemanticKeyRow[],
  scope: SemanticKeyScope,
): Promise<{ data: StoredSemanticKey[]; error: unknown }> {
  try {
    const { data, error } = await client.rpc(
      "expense_import_semantic_key_occurrences",
      {
        p_rows: rows,
        p_user_id: scope.userId,
        p_request_keys: scope.requestKeys,
      },
    );
    if (error) return { data: [], error };
    const answer = Array.isArray(data) ? data : [];
    const keys: Array<StoredSemanticKey | undefined> = new Array(rows.length);
    for (const item of answer) {
      const position = Number(item?.ordinal) - 1;
      const stored = Number(item?.stored_occurrences);
      if (
        !Number.isInteger(position) ||
        position < 0 ||
        position >= rows.length ||
        keys[position] !== undefined ||
        typeof item?.semantic_key !== "string" ||
        item.semantic_key.length === 0 ||
        !Number.isSafeInteger(stored) ||
        stored < 0
      ) {
        return { data: [], error: new Error("Malformed semantic key answer") };
      }
      keys[position] = { key: item.semantic_key, stored };
    }
    if (answer.length !== rows.length || keys.includes(undefined)) {
      return { data: [], error: new Error("Incomplete semantic key answer") };
    }
    return { data: keys as StoredSemanticKey[], error: null };
  } catch (error) {
    return { data: [], error };
  }
}

/**
 * Splits the distinct keys, in first-seen order, into lists whose encoded
 * `in` values (between `in.(` and `)`) fit `maxChars`. A key longer than that
 * is read on its own.
 */
export function chunkImportKeysForInFilter(
  keys: readonly string[],
  maxChars: number,
): string[][] {
  const separator = encodedLength(",");
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const key of new Set(keys)) {
    const valueSize = encodedLength(quotedInValue(key));
    if (current.length > 0 && size + separator + valueSize > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    size += (current.length > 0 ? separator : 0) + valueSize;
    current.push(key);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function readAllPages<Row extends { id?: unknown }>(
  chunk: string[],
  build: (chunk: string[], withCount: boolean) => ImportKeyLookupQuery<Row>,
): Promise<{ data: Row[]; error: unknown }> {
  const rows: Row[] = [];
  let total: number | null = null;
  let afterId: string | null = null;
  for (;;) {
    const first = afterId === null;
    let query = build(chunk, first);
    if (afterId !== null) query = query.gt("id", afterId);
    const answer = await query
      .order("id", { ascending: true })
      .limit(IMPORT_KEY_LOOKUP_PAGE_SIZE);
    if (answer.error) return { data: [], error: answer.error };
    const page = Array.isArray(answer.data) ? answer.data : [];
    if (first) total = typeof answer.count === "number" ? answer.count : null;
    rows.push(...page);
    // Done once the counted rows are read, or, without a count, on an
    // empty page. Rows deleted meanwhile end a page early; rows stored
    // meanwhile with a later id are read too.
    if (page.length === 0) return { data: rows, error: null };
    if (total !== null && rows.length >= total) {
      return { data: rows, error: null };
    }
    const lastId = page[page.length - 1]?.id;
    if (typeof lastId !== "string" || lastId === afterId) {
      return {
        data: [],
        error: new Error("Import key lookup could not page by id"),
      };
    }
    afterId = lastId;
  }
}

/**
 * The URL postgrest-js will send for `query` (its `url`, a protected field)
 * with the longest paging it can carry, or null when it cannot be read.
 */
function pagedUrlLength<Row>(query: ImportKeyLookupQuery<Row>): number | null {
  const paged = query
    .gt("id", LONGEST_ID)
    .order("id", { ascending: true })
    .limit(IMPORT_KEY_LOOKUP_PAGE_SIZE);
  const url = (paged as { url?: unknown }).url;
  return url instanceof URL ? url.href.length : null;
}

// As postgrest-js writes an `in` value: quoted when it holds `,`, `(` or `)`.
function quotedInValue(value: string): string {
  return value.includes(",") || value.includes("(") || value.includes(")")
    ? `"${value}"`
    : value;
}

// Form-urlencoding is per character, so a list's encoded size is the sum of
// its values' and separators' sizes.
function encodedLength(value: string): number {
  return new URLSearchParams([["v", value]]).toString().length - 2;
}
