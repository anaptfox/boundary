import { b, type InferSchema } from "@foxworth/boundary";
import type { LeaseSnapshot } from "@foxworth/boundary/control";
import type { Sha256Digest } from "@foxworth/boundary/program";
import type { SqliteJournal } from "../control-durable/sqliteJournal.ts";

export const scope = { kind: "workspace", id: "studio" } as const;
export const shortlistInput = b.object({
  workspace: b.literal(scope.id),
  expectedRevision: b.integer({ minimum: 0 }),
  titles: b.array(b.string({ minLength: 1 }), { minItems: 1 }),
});
export const shortlist = b.object({
  revision: b.integer({ minimum: 0 }),
  titles: b.array(b.string({ minLength: 1 })),
});
export type Shortlist = InferSchema<typeof shortlist>;

/** The host owns the state and an exact, transactional effect record in SQLite. */
export function createShortlistStore(journal: SqliteJournal, now: () => number) {
  const db = journal.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS shortlist (
      studio INTEGER PRIMARY KEY CHECK (studio = 1),
      revision INTEGER NOT NULL,
      titles TEXT NOT NULL
    );
    INSERT OR IGNORE INTO shortlist VALUES (1, 0, '[]');
    CREATE TABLE IF NOT EXISTS shortlist_effects (
      proposal_digest TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      titles TEXT NOT NULL
    );
  `);

  function decode(row: unknown): Shortlist {
    const { revision, titles } = row as { revision: number; titles: string };
    return { revision, titles: JSON.parse(titles) as string[] };
  }

  function read(): Shortlist {
    return decode(db.prepare("SELECT revision, titles FROM shortlist WHERE studio = 1").get());
  }

  function effect(proposalDigest: Sha256Digest): Shortlist | undefined {
    const row = db.prepare(`
      SELECT revision, titles FROM shortlist_effects WHERE proposal_digest = ?
    `).get(proposalDigest);
    return row === undefined ? undefined : decode(row);
  }

  function apply(input: InferSchema<typeof shortlistInput>, proposalDigest: Sha256Digest, lease: LeaseSnapshot) {
    const saved = { revision: input.expectedRevision + 1, titles: input.titles };
    journal.transaction(() => {
      const held = db.prepare(`
        SELECT 1 FROM records WHERE kind = 'attempt' AND digest = ?
          AND json_extract(data, '$.execution') = 'started'
          AND json_extract(data, '$.lease.owner') = ?
          AND json_extract(data, '$.lease.fence') = ?
          AND json_extract(data, '$.lease.expiresAt') > ?
      `).get(proposalDigest, lease.owner, lease.fence, now());
      if (!held) throw new Error("Stale execution lease");

      const titles = JSON.stringify(saved.titles);
      const update = db.prepare(`
        UPDATE shortlist SET revision = ?, titles = ?
        WHERE studio = 1 AND revision = ?
      `).run(saved.revision, titles, input.expectedRevision);
      if (update.changes !== 1) throw new Error("The reviewed revision changed");

      db.prepare("INSERT INTO shortlist_effects VALUES (?, ?, ?)")
        .run(proposalDigest, saved.revision, titles);
    });
    return saved;
  }

  function writeCount(): number {
    const row = db.prepare("SELECT count(*) AS count FROM shortlist_effects").get() as { count: number };
    return row.count;
  }

  return { read, effect, apply, writeCount };
}
