import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { ConversationsService } from './conversations.service';
import {
  ACK_MESSAGES,
  ARM_KEEP_DEADLINE,
  CREATE_CONVERSATION,
  FETCH_PENDING,
  KEEP_WINDOW,
  LEAVE_CONVERSATION,
  LIST_CONVERSATIONS,
  LIST_UNREAD_FROM_OUTBOX_WRONG,
  MARK_READ,
  SEND_MESSAGE,
} from './conversations.sql';
import {
  counters,
  describeTarget,
  dropRealDatabase,
  ID,
  openRealDatabase,
  rawOutbox,
  resetTables,
  seedPair,
  setCounters,
  wait,
} from './test-support/real-db';

/**
 * REAL POSTGRESQL. NO MOCKS, NO SKIP PATH.
 *
 * Everything asserted here is a property of a statement running against the
 * schema in backend/migrations/007_chat_threads.sql: ON CONFLICT, a CHECK, an
 * enum cast, a row lock, a snapshot boundary, a delete triggered by a counter.
 * A mock of the repository cannot have any of those properties, which is why
 * F8 insists on a real database in CI, and why this file fails rather than
 * skips when there is none.
 *
 * Several specs run a DRAFTED statement alongside the shipped one on identical
 * state. Those drafts are quoted here as evidence, with the measurement they
 * produce. They are not alternatives.
 */

/**
 * chat-design/chat-statements.sql:82-92, verbatim: the drafted mark-read, whose
 * SET list advances acked_n. F2. Kept as a string so the before/after runs in
 * one process against one fixture.
 */
const MARK_READ_DRAFT_F2 = `
WITH upd AS (
    UPDATE conversation_members m
       SET read_n         = GREATEST(m.read_n,  LEAST($3::bigint, peer.sent_n)),
           acked_n        = GREATEST(m.acked_n, LEAST($3::bigint, peer.sent_n)),
           last_active_at = NOW()
      FROM conversation_members peer
     WHERE m.conversation_id    = $1::uuid
       AND m.user_id            = $2::uuid
       AND peer.conversation_id = m.conversation_id
       AND peer.user_id        <> m.user_id
    RETURNING m.read_n, m.acked_n
)
SELECT read_n, acked_n FROM upd
`;

/** chat-design/chat-statements.sql:131, the drafted list ordering. F5. */
const LIST_ORDER_DRAFT_F5 = LIST_CONVERSATIONS.replace(
  /ORDER BY[\s\S]*?LIMIT/,
  'ORDER BY (c.kept_at IS NULL) DESC, c.last_activity_at DESC\n LIMIT',
);

/** The create statement with the ::conversation_role casts removed. F10(a). */
const CREATE_CONVERSATION_NO_CAST = CREATE_CONVERSATION.replace(
  /::conversation_role/g,
  '',
);

describe('conversations statements, against a real PostgreSQL', () => {
  let ds: DataSource;
  let service: ConversationsService;

  beforeAll(async () => {
    ds = await openRealDatabase();
    service = new ConversationsService(ds);
    const [{ v }] = await ds.query('SELECT version() AS v');
    // Not an assertion, a label: a failure below should say which server it
    // was talking to without anyone having to guess.
    // eslint-disable-next-line no-console
    console.log(`[conversations spec] ${describeTarget()} — ${v}`);
  }, 180000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      await ds.destroy();
    }
    await dropRealDatabase();
  }, 60000);

  // ------------------------------------------------------------------ fixture
  describe('the fixture itself', () => {
    it('inserts what it claims to insert, before anything else is asserted', async () => {
      const seeded = await seedPair(ds);
      // A fixture that inserted nothing makes every later "the row is absent"
      // assertion pass. This project has already been bitten by exactly that,
      // so the counts are asserted first and on their own.
      expect(seeded).toEqual({ users: 4, conversations: 1, members: 2 });

      const [{ outbox }] = await ds.query(
        'SELECT count(*)::int AS outbox FROM conversation_outbox',
      );
      expect(outbox).toBe(0);
    });

    it('rejects an empty-string body, so a blank bubble cannot be stored', async () => {
      await seedPair(ds);
      // conversation_outbox_has_content is
      //   CHECK (char_length(coalesce(body,'')) > 0 OR media_id IS NOT NULL)
      // (007_chat_threads.sql:299-300). A draft that said `body IS NOT NULL`
      // would admit '' here.
      await expect(rawOutbox(ds, ID.sharer, 1, '')).rejects.toMatchObject({
        code: '23514',
      });
    });
  });

  // ------------------------------------------------------------------- F2
  describe('F2 — the mark-read statement must not advance acked_n', () => {
    /**
     * The sequence both halves run: three messages accepted, recipient's
     * device has stored none, then a thread-open reporting n = peer_sent_n,
     * which is the only number a cold device has.
     */
    async function threeSendsThenColdThreadOpen(readStatement: string) {
      const seeded = await seedPair(ds, { kept: true });
      expect(seeded).toEqual({ users: 4, conversations: 1, members: 2 });

      for (const n of [1, 2, 3]) {
        const r = await service.send(
          ID.sharer,
          ID.conversation,
          n,
          `message ${n}`,
          null,
        );
        expect(r.verdict).toBe('accepted');
      }

      const before = await counters(ds, ID.listener);
      expect(before).toEqual({ sentN: 0, ackedN: 0, readN: 0 });
      const [{ held }] = await ds.query(
        'SELECT count(*)::int AS held FROM conversation_outbox',
      );
      expect(held).toBe(3);

      const peerSentN = (await counters(ds, ID.sharer)).sentN;
      expect(peerSentN).toBe(3);

      const opened = await ds.query(readStatement, [
        ID.conversation,
        ID.listener,
        peerSentN,
      ]);

      const pending = await ds.query(FETCH_PENDING, [ID.listener, 500]);

      // The device now acks honestly: it holds nothing.
      const [acked] = await ds.query(ACK_MESSAGES, [
        ID.conversation,
        ID.listener,
        0,
      ]);

      const [{ surviving }] = await ds.query(
        'SELECT count(*)::int AS surviving FROM conversation_outbox',
      );
      return {
        opened: opened[0],
        pendingCount: pending.length,
        bodiesDestroyedByAck: Number(acked.bodies_released),
        surviving,
        listener: await counters(ds, ID.listener),
        sender: await counters(ds, ID.sharer),
      };
    }

    it('THE BUG: the drafted statement destroys three undelivered messages', async () => {
      const m = await threeSendsThenColdThreadOpen(MARK_READ_DRAFT_F2);

      // Measured, PostgreSQL 15.20: the thread-open set acked_n to 3 for a
      // device that holds nothing.
      expect(Number(m.opened.read_n)).toBe(3);
      expect(Number(m.opened.acked_n)).toBe(3);
      // GET /pending now answers nothing, forever.
      expect(m.pendingCount).toBe(0);
      // And the next ack — the honest one, reporting 0 — deletes all three.
      expect(m.bodiesDestroyedByAck).toBe(3);
      expect(m.surviving).toBe(0);
      // While the sender's phone holds three SENT bubbles.
      expect(m.sender.sentN).toBe(3);
      expect(m.listener.ackedN).toBe(3);
    });

    it('THE FIX: the shipped statement leaves all three fetchable', async () => {
      const m = await threeSendsThenColdThreadOpen(MARK_READ);

      // read_n is clamped to what this device has stored, which is nothing.
      expect(Number(m.opened.read_n)).toBe(0);
      expect(Number(m.opened.acked_n)).toBe(0);
      // All three are still there to fetch.
      expect(m.pendingCount).toBe(3);
      // And the honest ack destroys nothing, because nothing was received.
      expect(m.bodiesDestroyedByAck).toBe(0);
      expect(m.surviving).toBe(3);
      expect(m.listener).toEqual({ sentN: 0, ackedN: 0, readN: 0 });
    });

    it('read_n catches up once the device has actually stored the bodies', async () => {
      await seedPair(ds, { kept: true });
      for (const n of [1, 2, 3]) {
        await service.send(ID.sharer, ID.conversation, n, `m${n}`, null);
      }
      // The device fetches and stores all three, then acks.
      const pending = await ds.query(FETCH_PENDING, [ID.listener, 500]);
      expect(pending.length).toBe(3);
      const ack = await service.ack(ID.listener, ID.conversation, 3);
      expect(ack).toEqual({ ackedN: 3, bodiesReleased: 3 });

      // NOW the thread-open can move read_n, because acked_n permits it.
      const read = await service.markRead(ID.listener, ID.conversation, 3);
      expect(read).toEqual({ readN: 3, ackedN: 3 });
    });

    it('acked_n does not appear as an assignment target in MARK_READ', async () => {
      // A structural guard, independent of any fixture: the one-token
      // regression this whole section exists to prevent is re-adding
      // `acked_n = ...` to that SET list.
      expect(MARK_READ).not.toMatch(/acked_n\s*=/);
      expect(MARK_READ_DRAFT_F2).toMatch(/acked_n\s*=/);
    });
  });

  // ------------------------------------------------------------------- F3
  describe('F3 — unread comes from the counters, not from the outbox', () => {
    it('the two formulas differ on identical state: 3 against 0', async () => {
      const seeded = await seedPair(ds, { kept: true });
      expect(seeded).toEqual({ users: 4, conversations: 1, members: 2 });

      for (const n of [1, 2, 3]) {
        const r = await service.send(ID.sharer, ID.conversation, n, `m${n}`, null);
        expect(r.verdict).toBe('accepted');
      }
      // The device stored all three and acked, which is immediate in this
      // design, so the bodies are gone. The human has not opened the thread.
      const ack = await service.ack(ID.listener, ID.conversation, 3);
      expect(ack).toEqual({ ackedN: 3, bodiesReleased: 3 });
      expect(await counters(ds, ID.listener)).toEqual({
        sentN: 0,
        ackedN: 3,
        readN: 0,
      });

      const shipped = await ds.query(LIST_CONVERSATIONS, [ID.listener, 50]);
      const drafted = await ds.query(LIST_UNREAD_FROM_OUTBOX_WRONG, [ID.listener]);

      expect(shipped.length).toBe(1);
      expect(drafted.length).toBe(1);
      expect(Number(shipped[0].unread)).toBe(3);
      // The outbox is empty because the ack released it, so count(*) is 0 —
      // a badge reading "nothing new" over three unread messages.
      expect(Number(drafted[0].unread)).toBe(0);
    });

    it('never goes negative when the peer’s counter is behind read_n', async () => {
      await seedPair(ds, { kept: true });
      // Reachable: the sweep's 30-day backstop advances a recipient's acked_n,
      // and read_n follows it, while the peer's sent_n is whatever it is.
      await setCounters(ds, ID.sharer, { sentN: 1 });
      await setCounters(ds, ID.listener, { ackedN: 5, readN: 5 });
      const rows = await ds.query(LIST_CONVERSATIONS, [ID.listener, 50]);
      expect(Number(rows[0].unread)).toBe(0);
    });

    it('is zero for a thread where only this account has spoken', async () => {
      await seedPair(ds, { kept: true });
      const r = await service.send(ID.listener, ID.conversation, 1, 'hello', null);
      expect(r.verdict).toBe('accepted');
      const rows = await ds.query(LIST_CONVERSATIONS, [ID.listener, 50]);
      expect(Number(rows[0].unread)).toBe(0);
      expect(Number(rows[0].my_sent_n)).toBe(1);
    });
  });

  // ------------------------------------------------------------------- F5
  describe('F5 — the list must lead with the tombstone term', () => {
    /**
     * More than one page, because that is the only size at which this defect
     * exists. A three-row fixture is green under both orderings and proves
     * nothing.
     */
    async function seedOnePageAndMore() {
      const seeded = await seedPair(ds, { kept: true });
      expect(seeded).toEqual({ users: 4, conversations: 1, members: 2 });

      await ds.query(
        `
        WITH k AS (
            INSERT INTO calls (id, sharer_id, listener_id, status)
            SELECT uuid_generate_v4(), $1::uuid, $2::uuid, 'ended'
              FROM generate_series(1, 61)
            RETURNING id
        ), numbered AS (
            SELECT id, row_number() OVER () AS i FROM k
        ), conv AS (
            INSERT INTO conversations
                   (origin_call_id, kept_at, closed_at, last_activity_at)
            SELECT numbered.id, NOW(),
                   CASE WHEN numbered.i = 61 THEN NOW() END,
                   CASE WHEN numbered.i = 61
                        THEN NOW() - INTERVAL '1000 minutes'
                        ELSE NOW() - (numbered.i * INTERVAL '1 minute') END
              FROM numbered
            RETURNING id
        )
        INSERT INTO conversation_members (conversation_id, user_id, role)
        SELECT conv.id, v.uid, v.role
          FROM conv,
               (VALUES ($1::uuid, 'sharer'::conversation_role),
                       ($2::uuid, 'listener'::conversation_role)) AS v(uid, role)
        `,
        [ID.sharer, ID.listener],
      );

      // ASSERT THE FIXTURE BEFORE ANY ASSERTION COUNTS. 62 conversations in
      // all: the pair's, 60 more live and kept, and one closed.
      const [bulk] = await ds.query(`
        SELECT (SELECT count(*)::int FROM conversations)                           AS total,
               (SELECT count(*)::int FROM conversations WHERE closed_at IS NOT NULL) AS closed,
               (SELECT count(*)::int FROM conversation_members)                    AS members
      `);
      expect(bulk).toEqual({ total: 62, closed: 1, members: 124 });
      return bulk;
    }

    it('serves the one tombstone on a 50-row page over 61 live threads', async () => {
      await seedOnePageAndMore();
      const page = await ds.query(LIST_CONVERSATIONS, [ID.listener, 50]);
      expect(page.length).toBe(50);
      const gone = page.filter((r: { state: string }) => r.state === 'gone');
      expect(gone.length).toBe(1);
      // And it leads the page, so a client that reads the first screen sees it.
      expect(page[0].state).toBe('gone');
    });

    it('THE DEFECT: the drafted ordering loses it entirely on the same state', async () => {
      await seedOnePageAndMore();
      const page = await ds.query(LIST_ORDER_DRAFT_F5, [ID.listener, 50]);
      expect(page.length).toBe(50);
      // Zero 'gone' rows. "Leaving removes the thread for both" is false for a
      // heavy user, and the client never deletes its local transcript because
      // it is never told to.
      expect(page.filter((r: { state: string }) => r.state === 'gone').length).toBe(0);
    });

    it('the drafted and shipped orderings differ only in that term', () => {
      // Guards the comparison above from drifting into comparing two unrelated
      // statements, which would make the previous test a tautology.
      expect(LIST_ORDER_DRAFT_F5).not.toEqual(LIST_CONVERSATIONS);
      expect(LIST_CONVERSATIONS).toContain('(c.closed_at IS NOT NULL) DESC');
      expect(LIST_ORDER_DRAFT_F5).not.toContain('(c.closed_at IS NOT NULL) DESC');
    });
  });

  // ------------------------------------------------------------------- F10
  describe('F10 — create: the casts, and the id under genuine concurrency', () => {
    it('without ::conversation_role the member insert raises 42804', async () => {
      // Guard the mutation itself: if the replace stopped biting, the
      // assertion below would be testing the shipped statement twice.
      expect(CREATE_CONVERSATION_NO_CAST).not.toEqual(CREATE_CONVERSATION);
      expect(CREATE_CONVERSATION_NO_CAST).not.toContain('conversation_role');

      await resetTables(ds);
      await ds.query(
        `INSERT INTO users (id, anonymous) VALUES ($1, TRUE), ($2, TRUE), ($3, TRUE)`,
        [ID.tombstone, ID.sharer, ID.listener],
      );
      await ds.query(
        `INSERT INTO calls (id, sharer_id, listener_id, status)
         VALUES ($1, $2, $3, 'ended')`,
        [ID.call, ID.sharer, ID.listener],
      );

      await expect(
        ds.query(CREATE_CONVERSATION_NO_CAST, [ID.call, ID.sharer, 'topic']),
      ).rejects.toMatchObject({ code: '42804' });

      // And the cast version, on the same state, works.
      const [row] = await ds.query(CREATE_CONVERSATION, [
        ID.call,
        ID.sharer,
        'topic',
      ]);
      expect(row.authorised).toBe(true);
      expect(row.created).toBe(true);
      expect(Number(row.member_rows)).toBe(2);
      expect(row.conversation_id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('derives both members from the calls row, so a non-participant is refused', async () => {
      await resetTables(ds);
      await ds.query(
        `INSERT INTO users (id, anonymous) VALUES ($1,TRUE),($2,TRUE),($3,TRUE),($4,TRUE)`,
        [ID.tombstone, ID.sharer, ID.listener, ID.stranger],
      );
      await ds.query(
        `INSERT INTO calls (id, sharer_id, listener_id, status)
         VALUES ($1, $2, $3, 'ended')`,
        [ID.call, ID.sharer, ID.listener],
      );

      await expect(
        service.createFromCall(ID.stranger, ID.call, null),
      ).rejects.toBeInstanceOf(ForbiddenException);
      const [{ n }] = await ds.query(
        'SELECT count(*)::int AS n FROM conversations',
      );
      expect(n).toBe(0);

      // A participant gets both member rows, and neither is the stranger.
      const made = await service.createFromCall(ID.sharer, ID.call, null);
      expect(made.created).toBe(true);
      const members = await ds.query(
        `SELECT user_id, role FROM conversation_members
          WHERE conversation_id = $1 ORDER BY role`,
        [made.conversationId],
      );
      // ORDER BY role on an enum column sorts by the ENUM's declaration order
      // (007_chat_threads.sql:48 declares 'sharer' first), not alphabetically.
      expect(members).toEqual([
        { user_id: ID.sharer, role: 'sharer' },
        { user_id: ID.listener, role: 'listener' },
      ]);
    });

    it(
      'the concurrent loser gets NO id from the statement, and the service still returns one',
      async () => {
        await resetTables(ds);
        await ds.query(
          `INSERT INTO users (id, anonymous) VALUES ($1,TRUE),($2,TRUE),($3,TRUE)`,
          [ID.tombstone, ID.sharer, ID.listener],
        );
        await ds.query(
          `INSERT INTO calls (id, sharer_id, listener_id, status)
           VALUES ($1, $2, $3, 'ended')`,
          [ID.call, ID.sharer, ID.listener],
        );

        // TWO CONNECTIONS, REAL INTERLEAVING. The winner holds its transaction
        // open; the loser's statement is issued while that transaction is still
        // uncommitted, so it blocks on the unique index's speculative
        // insertion. Two sequential calls cannot produce this state and would
        // make the assertions below vacuous.
        const winner = ds.createQueryRunner();
        const loser = ds.createQueryRunner();
        try {
          await winner.connect();
          await loser.connect();
          await winner.startTransaction();
          const [won] = await winner.query(CREATE_CONVERSATION, [
            ID.call,
            ID.sharer,
            'topic',
          ]);
          expect(won.created).toBe(true);
          expect(won.conversation_id).toBeTruthy();

          await loser.startTransaction();
          let settled = false;
          const losing = loser
            .query(CREATE_CONVERSATION, [ID.call, ID.listener, 'topic'])
            .then((r) => {
              settled = true;
              return r;
            });

          // PROVE THE BLOCK IS REAL. If this assertion ever passes trivially
          // because the loser finished, the test is no longer testing a race.
          await wait(400);
          expect(settled).toBe(false);

          await winner.commitTransaction();
          const [lost] = await losing;
          expect(settled).toBe(true);

          // THE MEASURED F10 FACT: ON CONFLICT DO NOTHING returns nothing, and
          // the `existing` CTE read a snapshot from before the commit. So the
          // loser is authorised and has no id.
          expect(lost.authorised).toBe(true);
          expect(lost.created).toBe(false);
          expect(lost.conversation_id).toBeNull();
          expect(Number(lost.member_rows)).toBe(0);

          await loser.commitTransaction();

          // THE LOAD-BEARING BENEFIT THAT DOES HOLD: exactly one conversation
          // and exactly two member rows survive the race.
          const [after] = await ds.query(`
            SELECT (SELECT count(*)::int FROM conversations)        AS conversations,
                   (SELECT count(*)::int FROM conversation_members) AS members
          `);
          expect(after).toEqual({ conversations: 1, members: 2 });
        } finally {
          if (winner.isTransactionActive) await winner.rollbackTransaction();
          if (loser.isTransactionActive) await loser.rollbackTransaction();
          await winner.release();
          await loser.release();
        }
      },
      20000,
    );

    it(
      'the service chain hands the blocked caller the winner’s id',
      async () => {
        await resetTables(ds);
        await ds.query(
          `INSERT INTO users (id, anonymous) VALUES ($1,TRUE),($2,TRUE),($3,TRUE)`,
          [ID.tombstone, ID.sharer, ID.listener],
        );
        await ds.query(
          `INSERT INTO calls (id, sharer_id, listener_id, status)
           VALUES ($1, $2, $3, 'ended')`,
          [ID.call, ID.sharer, ID.listener],
        );

        const winner = ds.createQueryRunner();
        try {
          await winner.connect();
          await winner.startTransaction();
          const [won] = await winner.query(CREATE_CONVERSATION, [
            ID.call,
            ID.sharer,
            'topic',
          ]);
          expect(won.conversation_id).toBeTruthy();

          // The real endpoint path, blocked behind the open transaction.
          let settled = false;
          const losing = service
            .createFromCall(ID.listener, ID.call, 'topic')
            .then((r) => {
              settled = true;
              return r;
            });
          await wait(400);
          expect(settled).toBe(false);

          await winner.commitTransaction();
          const lost = await losing;

          // Both callers end up with a usable id. Only one created it.
          expect(lost.conversationId).toBe(won.conversation_id);
          expect(lost.created).toBe(false);
        } finally {
          if (winner.isTransactionActive) await winner.rollbackTransaction();
          await winner.release();
        }
      },
      20000,
    );

    it('a second sequential create adopts the existing row', async () => {
      await resetTables(ds);
      await ds.query(
        `INSERT INTO users (id, anonymous) VALUES ($1,TRUE),($2,TRUE),($3,TRUE)`,
        [ID.tombstone, ID.sharer, ID.listener],
      );
      await ds.query(
        `INSERT INTO calls (id, sharer_id, listener_id, status)
         VALUES ($1, $2, $3, 'ended')`,
        [ID.call, ID.sharer, ID.listener],
      );
      const first = await service.createFromCall(ID.sharer, ID.call, 'topic');
      const second = await service.createFromCall(ID.listener, ID.call, 'topic');
      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(second.conversationId).toBe(first.conversationId);
      const [{ members }] = await ds.query(
        'SELECT count(*)::int AS members FROM conversation_members',
      );
      expect(members).toBe(2);
    });

    it('refuses a call whose two sides are the same account', async () => {
      await resetTables(ds);
      await ds.query(
        `INSERT INTO users (id, anonymous) VALUES ($1,TRUE),($2,TRUE)`,
        [ID.tombstone, ID.sharer],
      );
      // Reachable under D9: both parties delete, and both columns become the
      // tombstone. A one-member conversation breaks every peer self-join here.
      await ds.query(
        `INSERT INTO calls (id, sharer_id, listener_id, status)
         VALUES ($1, $2, $2, 'ended')`,
        [ID.call, ID.sharer],
      );
      await expect(
        service.createFromCall(ID.sharer, ID.call, null),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ------------------------------------------------------------------ send
  describe('send — contiguity, idempotence and the six refusals', () => {
    it('accepts n = sent_n + 1, refuses a gap without storing it, then accepts the gap filled', async () => {
      const seeded = await seedPair(ds, { kept: true });
      expect(seeded).toEqual({ users: 4, conversations: 1, members: 2 });

      const one = await service.send(ID.sharer, ID.conversation, 1, 'one', null);
      expect(one.verdict).toBe('accepted');
      expect(one.serverSentN).toBe(1);

      const three = await service.send(ID.sharer, ID.conversation, 3, 'three', null);
      expect(three.verdict).toBe('out_of_order');
      // The refusal carries the server's number so the client renumbers down.
      expect(three.serverSentN).toBe(1);
      const [{ n }] = await ds.query(
        'SELECT count(*)::int AS n FROM conversation_outbox',
      );
      expect(n).toBe(1);
      expect((await counters(ds, ID.sharer)).sentN).toBe(1);

      const two = await service.send(ID.sharer, ID.conversation, 2, 'two', null);
      expect(two.verdict).toBe('accepted');
      expect(two.serverSentN).toBe(2);
    });

    it('a retry of an accepted n stores one row and answers already_accepted', async () => {
      await seedPair(ds, { kept: true });
      const first = await service.send(ID.sharer, ID.conversation, 1, 'one', null);
      expect(first.verdict).toBe('accepted');
      const retry = await service.send(ID.sharer, ID.conversation, 1, 'one', null);
      expect(retry.verdict).toBe('already_accepted');
      expect(retry.serverSentN).toBe(1);
      const [{ n }] = await ds.query(
        'SELECT count(*)::int AS n FROM conversation_outbox',
      );
      expect(n).toBe(1);
    });

    it('the PK makes a raw duplicate 23505, but does NOT forbid a gap', async () => {
      await seedPair(ds, { kept: true });
      await rawOutbox(ds, ID.sharer, 1, 'one');
      await expect(rawOutbox(ds, ID.sharer, 1, 'again')).rejects.toMatchObject({
        code: '23505',
      });
      // Documented, not desired: the PK constrains uniqueness only. A gap is
      // refused one layer up, by the send statement above — which is why that
      // test and this one are separate.
      await rawOutbox(ds, ID.sharer, 7, 'a gap');
      const [{ n }] = await ds.query(
        'SELECT count(*)::int AS n FROM conversation_outbox WHERE sender_n = 7',
      );
      expect(n).toBe(1);
    });

    it('refuses not_kept, closed, not_a_member and bad_media', async () => {
      await seedPair(ds, { kept: false });
      expect(
        (await service.send(ID.sharer, ID.conversation, 1, 'x', null)).verdict,
      ).toBe('not_kept');

      await seedPair(ds, { kept: true, closed: true });
      expect(
        (await service.send(ID.sharer, ID.conversation, 1, 'x', null)).verdict,
      ).toBe('closed');

      await seedPair(ds, { kept: true });
      expect(
        (await service.send(ID.stranger, ID.conversation, 1, 'x', null)).verdict,
      ).toBe('not_a_member');
      // D8: a refused file is its own visible state, distinct from "not sent".
      expect(
        (await service.send(ID.sharer, ID.conversation, 1, null, ID.absent))
          .verdict,
      ).toBe('bad_media');
      const [{ n }] = await ds.query(
        'SELECT count(*)::int AS n FROM conversation_outbox',
      );
      expect(n).toBe(0);
    });

    it('accepts media this sender really uploaded to this conversation', async () => {
      await seedPair(ds, { kept: true });
      const [media] = await ds.query(
        `INSERT INTO conversation_media
                (conversation_id, uploader_id, object_path, content_type,
                 byte_size, purge_at)
         VALUES ($1, $2, 'users/a/one.jpg', 'image/jpeg', 1234, NOW() + INTERVAL '30 days')
         RETURNING id`,
        [ID.conversation, ID.sharer],
      );
      const r = await service.send(
        ID.sharer,
        ID.conversation,
        1,
        null,
        media.id,
      );
      expect(r.verdict).toBe('accepted');
      const [row] = await ds.query(
        'SELECT last_has_media FROM conversations WHERE id = $1',
        [ID.conversation],
      );
      expect(row.last_has_media).toBe(true);
    });

    it('refuses a message with neither body nor media before it reaches the CHECK', async () => {
      await seedPair(ds, { kept: true });
      await expect(
        service.send(ID.sharer, ID.conversation, 1, null, null),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.send(ID.sharer, ID.conversation, 1, '', null),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('writes sent_n and leaves the other two counters alone', async () => {
      await seedPair(ds, { kept: true });
      await setCounters(ds, ID.sharer, { ackedN: 2, readN: 1 });
      const before = await counters(ds, ID.sharer);
      await service.send(ID.sharer, ID.conversation, 1, 'one', null);
      const after = await counters(ds, ID.sharer);
      expect(after.sentN).toBe(1);
      expect(after.ackedN).toBe(before.ackedN);
      expect(after.readN).toBe(before.readN);
    });
  });

  // ------------------------------------------------------------------- ack
  describe('ack — the only writer of acked_n, and the only destructive call', () => {
    it('releases exactly the bodies at or below the new watermark', async () => {
      await seedPair(ds, { kept: true });
      for (const n of [1, 2, 3]) {
        await service.send(ID.sharer, ID.conversation, n, `m${n}`, null);
      }
      const r = await service.ack(ID.listener, ID.conversation, 2);
      expect(r).toEqual({ ackedN: 2, bodiesReleased: 2 });
      const rows = await ds.query(
        'SELECT sender_n::int AS n FROM conversation_outbox ORDER BY sender_n',
      );
      expect(rows).toEqual([{ n: 3 }]);
    });

    it('clamps to what the peer actually sent, and never moves backwards', async () => {
      await seedPair(ds, { kept: true });
      await service.send(ID.sharer, ID.conversation, 1, 'one', null);
      // A device claiming 99 is not believed past the peer's sent_n.
      expect(await service.ack(ID.listener, ID.conversation, 99)).toEqual({
        ackedN: 1,
        bodiesReleased: 1,
      });
      // And a later, lower ack does not un-release anything.
      expect(await service.ack(ID.listener, ID.conversation, 0)).toEqual({
        ackedN: 1,
        bodiesReleased: 0,
      });
    });

    it('refuses a non-member', async () => {
      await seedPair(ds, { kept: true });
      await expect(
        service.ack(ID.stranger, ID.conversation, 1),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('writes acked_n and leaves sent_n and read_n alone', async () => {
      await seedPair(ds, { kept: true });
      await service.send(ID.sharer, ID.conversation, 1, 'one', null);
      const before = await counters(ds, ID.listener);
      await service.ack(ID.listener, ID.conversation, 1);
      const after = await counters(ds, ID.listener);
      expect(after.ackedN).toBe(1);
      expect(after.sentN).toBe(before.sentN);
      expect(after.readN).toBe(before.readN);
    });
  });

  // ---------------------------------------------------------------- pending
  describe('fetch pending', () => {
    it('serves only the peer’s unacked bodies, and nothing from a closed thread', async () => {
      await seedPair(ds, { kept: true });
      await service.send(ID.sharer, ID.conversation, 1, 'theirs', null);
      await service.send(ID.listener, ID.conversation, 1, 'mine', null);

      const mine = await service.pending(ID.listener);
      expect(mine.map((m) => m.body)).toEqual(['theirs']);
      const theirs = await service.pending(ID.sharer);
      expect(theirs.map((m) => m.body)).toEqual(['mine']);

      await service.leave(ID.sharer, ID.conversation);
      expect(await service.pending(ID.listener)).toEqual([]);
    });

    it('redelivers after a lost response, because nothing is deleted here', async () => {
      await seedPair(ds, { kept: true });
      await service.send(ID.sharer, ID.conversation, 1, 'one', null);
      const first = await service.pending(ID.listener);
      const again = await service.pending(ID.listener);
      expect(first.length).toBe(1);
      expect(again.map((m) => m.senderN)).toEqual(first.map((m) => m.senderN));
    });
  });

  // ------------------------------------------------------------------- keep
  describe('keep — mutual consent under two concurrent answers', () => {
    it('one side alone leaves the thread unkept and unwritable', async () => {
      await seedPair(ds, { kept: false });
      const mine = await service.keep(ID.sharer, ID.conversation);
      expect(mine.myKeepAt).toBeTruthy();
      expect(mine.keptAt).toBeNull();
      expect(
        (await service.send(ID.sharer, ID.conversation, 1, 'x', null)).verdict,
      ).toBe('not_kept');
    });

    it(
      'TWO OVERLAPPING KEEPS both end with kept_at set',
      async () => {
        await seedPair(ds, { kept: false });

        // The keep sheet appears on both phones when the session ends, so two
        // people answering at once is the normal case. Held open on one
        // connection while the other blocks on KEEP_LOCK.
        const first = service.keep(ID.sharer, ID.conversation);
        const second = service.keep(ID.listener, ID.conversation);
        const [a, b] = await Promise.all([first, second]);

        // Exactly one of the two promotes: whichever took the lock second is
        // the one whose snapshot contains both consents.
        const promoted = [a.keptAt, b.keptAt].filter((x) => x !== null);
        expect(promoted.length).toBe(1);

        const [conv] = await ds.query(
          'SELECT kept_at FROM conversations WHERE id = $1',
          [ID.conversation],
        );
        expect(conv.kept_at).not.toBeNull();

        const [{ undecided }] = await ds.query(
          `SELECT count(*)::int AS undecided FROM conversation_members
            WHERE conversation_id = $1 AND keep_at IS NULL`,
          [ID.conversation],
        );
        expect(undecided).toBe(0);

        // And the thread is now writable.
        expect(
          (await service.send(ID.sharer, ID.conversation, 1, 'x', null)).verdict,
        ).toBe('accepted');
      },
      20000,
    );

    it('refuses a non-member and a closed conversation', async () => {
      await seedPair(ds, { kept: false });
      await expect(
        service.keep(ID.stranger, ID.conversation),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await service.leave(ID.sharer, ID.conversation);
      await expect(service.keep(ID.sharer, ID.conversation)).rejects.toThrow();
    });
  });

  // ------------------------------------------------------------------ leave
  describe('leave — a tombstone, not an absence', () => {
    it('keeps the row and the first leaver’s instant', async () => {
      await seedPair(ds, { kept: true });
      const first = await service.leave(ID.sharer, ID.conversation);
      expect(first.closedAt).toBeTruthy();
      const second = await service.leave(ID.listener, ID.conversation);
      expect(new Date(second.closedAt).getTime()).toBe(
        new Date(first.closedAt).getTime(),
      );
      const [{ n }] = await ds.query(
        'SELECT count(*)::int AS n FROM conversations',
      );
      expect(n).toBe(1);
      const rows = await ds.query(LIST_CONVERSATIONS, [ID.listener, 50]);
      expect(rows[0].state).toBe('gone');
    });

    it('refuses a non-member, so a guessed uuid cannot close a stranger’s thread', async () => {
      await seedPair(ds, { kept: true });
      await expect(
        service.leave(ID.stranger, ID.conversation),
      ).rejects.toBeInstanceOf(ForbiddenException);
      const rows = await ds.query(LEAVE_CONVERSATION, [ID.absent, ID.sharer]);
      expect(rows).toEqual([]);
    });
  });

  // -------------------------------------------------------------------- D5
  describe('D5 — the arming endpoint is what starts the clock', () => {
    it('keep_deadline is NULL until a session end is reported', async () => {
      await seedPair(ds, { kept: false });
      const [before] = await ds.query(
        'SELECT keep_deadline FROM conversations WHERE id = $1',
        [ID.conversation],
      );
      // Nullable with no default: D5 anchors the clock to session END, and a
      // DEFAULT would anchor it to a session the product requires to be
      // untimed. The _unarmed sweep index exists for exactly this state.
      expect(before.keep_deadline).toBeNull();

      const armed = await service.reportSessionEnd(ID.sharer, ID.conversation);
      expect(armed.keepDeadline).toBeTruthy();

      const [{ hours }] = await ds.query(
        `SELECT round(EXTRACT(EPOCH FROM (keep_deadline - NOW())) / 3600)::int AS hours
           FROM conversations WHERE id = $1`,
        [ID.conversation],
      );
      expect(hours).toBe(24);
      expect(KEEP_WINDOW).toBe('24 hours');
    });

    it('the FIRST report wins, so neither side can extend the hold', async () => {
      await seedPair(ds, { kept: false });
      const first = await service.reportSessionEnd(ID.sharer, ID.conversation);
      await ds.query(
        `UPDATE conversations SET keep_deadline = NOW() + INTERVAL '1 hour'
          WHERE id = $1`,
        [ID.conversation],
      );
      const [pinned] = await ds.query(
        'SELECT keep_deadline FROM conversations WHERE id = $1',
        [ID.conversation],
      );
      const second = await service.reportSessionEnd(ID.listener, ID.conversation);
      expect(new Date(second.keepDeadline as Date).getTime()).toBe(
        new Date(pinned.keep_deadline).getTime(),
      );
      expect(first.keepDeadline).toBeTruthy();
    });

    it('arms nothing for a kept thread, a closed thread or a non-member', async () => {
      await seedPair(ds, { kept: true });
      expect(
        (await service.reportSessionEnd(ID.sharer, ID.conversation)).keepDeadline,
      ).toBeNull();

      await seedPair(ds, { kept: false, closed: true });
      expect(
        (await service.reportSessionEnd(ID.sharer, ID.conversation)).keepDeadline,
      ).toBeNull();

      await seedPair(ds, { kept: false });
      expect(
        (await service.reportSessionEnd(ID.stranger, ID.conversation))
          .keepDeadline,
      ).toBeNull();
      const [row] = await ds.query(
        'SELECT keep_deadline FROM conversations WHERE id = $1',
        [ID.conversation],
      );
      expect(row.keep_deadline).toBeNull();

      // And the statement itself returns no row for an unknown conversation.
      expect(
        await ds.query(ARM_KEEP_DEADLINE, [ID.absent, ID.sharer, KEEP_WINDOW]),
      ).toEqual([]);
    });

    it('the armed row is the one the _unarmed index stops matching', async () => {
      await seedPair(ds, { kept: false });
      const unarmed = async () =>
        (
          await ds.query(
            `SELECT count(*)::int AS n FROM conversations
              WHERE kept_at IS NULL AND keep_deadline IS NULL`,
          )
        )[0].n;
      expect(await unarmed()).toBe(1);
      await service.reportSessionEnd(ID.sharer, ID.conversation);
      expect(await unarmed()).toBe(0);
      const [{ n }] = await ds.query(
        `SELECT count(*)::int AS n FROM conversations
          WHERE kept_at IS NULL AND keep_deadline IS NOT NULL`,
      );
      expect(n).toBe(1);
    });
  });

  // -------------------------------------------------------------------- D4
  describe('D4 — last seen is reciprocal, in both directions', () => {
    it('a viewer who has turned theirs off is blind', async () => {
      await seedPair(ds, {
        kept: true,
        sharerLastSeenEnabled: true,
        listenerLastSeenEnabled: false,
      });
      await ds.query(
        `UPDATE conversation_members SET last_active_at = NOW()
          WHERE conversation_id = $1`,
        [ID.conversation],
      );
      // The listener has it off, so the listener cannot see the sharer's.
      const asListener = await ds.query(LIST_CONVERSATIONS, [ID.listener, 50]);
      expect(asListener[0].peer_last_active_day).toBeNull();
    });

    it('a peer who has turned theirs off is hidden', async () => {
      await seedPair(ds, {
        kept: true,
        sharerLastSeenEnabled: true,
        listenerLastSeenEnabled: false,
      });
      await ds.query(
        `UPDATE conversation_members SET last_active_at = NOW()
          WHERE conversation_id = $1`,
        [ID.conversation],
      );
      // The sharer has it on but the listener does not, so the sharer sees null.
      const asSharer = await ds.query(LIST_CONVERSATIONS, [ID.sharer, 50]);
      expect(asSharer[0].peer_last_active_day).toBeNull();
    });

    it('both on: published at day granularity only', async () => {
      await seedPair(ds, { kept: true });
      await ds.query(
        `UPDATE conversation_members SET last_active_at = NOW()
          WHERE conversation_id = $1`,
        [ID.conversation],
      );
      const rows = await ds.query(LIST_CONVERSATIONS, [ID.sharer, 50]);
      const day: Date = rows[0].peer_last_active_day;
      expect(day).toBeTruthy();
      // The published value is the day, not the instant: it must equal
      // date_trunc('day', NOW()) and not NOW() itself.
      const [check] = await ds.query(
        `SELECT ($1::timestamptz = date_trunc('day', NOW())) AS is_day,
                ($1::timestamptz = NOW())                    AS is_instant`,
        [day],
      );
      expect(check.is_day).toBe(true);
      expect(check.is_instant).toBe(false);
    });
  });

  // ---------------------------------------------------------------- privacy
  describe('the list carries no plaintext', () => {
    it('returns no body column for a thread with three pending bodies', async () => {
      await seedPair(ds, { kept: true });
      for (const n of [1, 2, 3]) {
        await service.send(ID.sharer, ID.conversation, n, `secret ${n}`, null);
      }
      const rows = await ds.query(LIST_CONVERSATIONS, [ID.listener, 50]);
      expect(rows.length).toBe(1);
      const serialised = JSON.stringify(rows[0]);
      expect(serialised).not.toContain('secret');
      expect(Object.keys(rows[0])).not.toContain('body');
      expect(Object.keys(rows[0])).not.toContain('last_body');
      // What it does carry: who, when, whether there was a file, and a count.
      expect(rows[0].last_sender_id).toBe(ID.sharer);
      expect(Number(rows[0].unread)).toBe(3);
      expect(rows[0].last_has_media).toBe(false);
    });
  });

  // ------------------------------------------------- statement-level sanity
  describe('the statements the service runs', () => {
    it('every one answers in rows, not TypeORM’s [rows, rowCount] pair', async () => {
      // PostgresQueryRunner.query returns [rows, rowCount] when the command tag
      // is UPDATE or DELETE. Each statement here is wrapped so the outermost
      // tag is SELECT; a regression would hand the service a two-element array
      // and `rows.length` would find a member for every caller.
      await seedPair(ds, { kept: true });
      for (const sql of [
        MARK_READ,
        ARM_KEEP_DEADLINE,
        LEAVE_CONVERSATION,
      ] as const) {
        expect(sql.trimStart().startsWith('WITH upd AS (')).toBe(true);
        expect(sql.trimEnd().endsWith('FROM upd')).toBe(true);
      }
      const rows = await ds.query(MARK_READ, [ID.conversation, ID.sharer, 0]);
      expect(Array.isArray(rows)).toBe(true);
      expect(rows.length).toBe(1);
      expect(typeof rows[0]).toBe('object');
      expect(rows[0]).toHaveProperty('read_n');
    });

    it('SEND_MESSAGE always returns exactly one row, for every verdict', async () => {
      await seedPair(ds, { kept: true });
      const cases: unknown[][] = [
        [ID.conversation, ID.sharer, 1, 'ok', null],
        [ID.conversation, ID.sharer, 1, 'retry', null],
        [ID.conversation, ID.sharer, 9, 'gap', null],
        [ID.conversation, ID.stranger, 1, 'nope', null],
        [ID.absent, ID.sharer, 1, 'nowhere', null],
      ];
      for (const args of cases) {
        const rows = await ds.query(SEND_MESSAGE, args);
        expect(rows.length).toBe(1);
        expect(typeof rows[0].verdict).toBe('string');
      }
    });
  });
});
