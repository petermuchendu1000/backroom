/**
 * The two statements this module runs. Raw parameterised SQL, for the reason
 * ConversationsService gives: the schema is owned by backend/migrations/*.sql,
 * synchronize is off, and a TypeORM entity would be a second description of the
 * same tables to keep in step.
 *
 * BOTH STATEMENTS TEST MEMBERSHIP IN THEIR OWN WHERE CLAUSE. Not in a guard,
 * not in a service-level `if`, not in a route parameter — in the statement, so
 * there is no ordering in which the authorisation can be skipped and still
 * produce a row. A mediaId is a uuid, and a uuid is not an access control.
 */

/**
 * INSERT one media row. $1 conversation, $2 uploader, $3 media id, $4
 * object_path, $5 content_type, $6 byte_size, $7 retention interval.
 *
 * WHY THE ID IS SUPPLIED RATHER THAN DEFAULTED. object_path contains the id
 * (users/<uploader>/<id>), so the path and the row must agree, and the only way
 * to get that from a DEFAULT uuid_generate_v4() is to insert, read the id back
 * and then build the path — which means a second statement and a window in
 * which the row names a path nothing will ever write. Generating the uuid in
 * the application with crypto.randomUUID() closes it. Nothing about the id
 * comes from the client.
 *
 * purge_at IS NOW() + $7, COMPUTED BY POSTGRES. The sweep's predicates are all
 * `purge_at <= NOW()` against the same clock, so computing this in Node would
 * put application clock skew between a row's deadline and the sweep that reads
 * it — a few seconds either way is harmless, a misconfigured container clock is
 * a file that is either immortal or deleted on arrival.
 *
 * RETURNS EXACTLY ONE ROW, ALWAYS, so "not a member" is a verdict and not an
 * empty result that could equally mean the statement did not run.
 */
export const INSERT_MEDIA = `
WITH member AS (
    SELECT 1 AS ok
      FROM conversation_members
     WHERE conversation_id = $1::uuid
       AND user_id         = $2::uuid
),
ins AS (
    INSERT INTO conversation_media
           (id, conversation_id, uploader_id, object_path, content_type,
            byte_size, purge_at)
    SELECT $3::uuid, $1::uuid, $2::uuid, $4::text, $5::text,
           $6::bigint, NOW() + $7::interval
      FROM member
    RETURNING id, purge_at
)
SELECT EXISTS (SELECT 1 FROM member)  AS is_member,
       (SELECT id       FROM ins)     AS media_id,
       (SELECT purge_at FROM ins)     AS purge_at
`;

/**
 * Resolve one media row FOR SERVING. $1 conversation, $2 caller, $3 media id.
 *
 * THE GATE IS INSIDE THE `visible` CTE, NOT APPLIED TO ITS RESULT.
 *
 * `visible` is empty unless the caller is a member of the conversation named in
 * the PATH, so for a non-member object_path never leaves the database at all —
 * there is no version of this where the service holds the path and then decides
 * not to use it. That is the difference between a check and an afterthought,
 * and media.upload.spec.ts asserts it on the row shape (is_member false,
 * object_path null) as well as on the HTTP status.
 *
 * `md.conversation_id = $1::uuid` is the second half, and it is what refuses a
 * member of a DIFFERENT conversation who has somehow learned a mediaId: they
 * are a member of their own conversation, so passing their own id in the path
 * satisfies `member`, but then the media row is not in it; passing the victim's
 * conversation id satisfies `md.conversation_id` but not `member`. Both answer
 * nothing, and both are tested.
 *
 * `deleted_at IS NULL` is the third: once the sweep has unlinked the bytes the
 * row is a tombstone, and serving from it would be a guaranteed ENOENT.
 */
/**
 * IS THE CALLER A MEMBER? $1 conversation, $2 caller. One row, always.
 *
 * A CHEAP PROBE RUN FIRST, NOT A REPLACEMENT FOR THE GATE. INSERT_MEDIA's
 * `FROM member` is still the authoritative authorisation and is still the only
 * thing that decides whether a row appears — there is deliberately no ordering
 * in which that can be skipped. This statement exists because of WHAT HAPPENED
 * BEFORE IT, which was measured: store() read and buffered the whole body, ran
 * the full JPEG/PNG structural rebuild, and created
 * `<media.root>/users/<callerId>/` BEFORE the INSERT decided the caller was not
 * a member. So any authenticated account could make the server buffer 5 MiB, do
 * the CPU work and leave a directory under the media root for any conversation
 * id it liked, and be told 403 at no cost to itself — on an endpoint with no
 * rate limit. MEASURED: a non-member upload returned 403 with 0 rows and 0
 * files, and `users/` gained `eeeeeeee-0000-0000-0000-00000000000e`, an account
 * that is a member of no conversation and stored nothing.
 *
 * Refusing here makes a membership refusal the CHEAPEST request on the endpoint
 * instead of the most expensive one.
 */
export const CALLER_IS_MEMBER = `
SELECT EXISTS (
         SELECT 1
           FROM conversation_members
          WHERE conversation_id = $1::uuid
            AND user_id         = $2::uuid
       ) AS is_member
`;

export const FIND_MEDIA_FOR_MEMBER = `
WITH member AS (
    SELECT 1 AS ok
      FROM conversation_members
     WHERE conversation_id = $1::uuid
       AND user_id         = $2::uuid
),
visible AS (
    SELECT md.object_path, md.content_type, md.byte_size
      FROM conversation_media md
     WHERE EXISTS (SELECT 1 FROM member)
       AND md.id              = $3::uuid
       AND md.conversation_id = $1::uuid
       AND md.deleted_at IS NULL
)
SELECT EXISTS (SELECT 1 FROM member)            AS is_member,
       (SELECT object_path  FROM visible)       AS object_path,
       (SELECT content_type FROM visible)       AS content_type,
       (SELECT byte_size    FROM visible)::text AS byte_size
`;
