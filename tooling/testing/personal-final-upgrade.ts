import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { migrationSandbox } from './migration-sandbox.ts';
import { reviewMigrations } from './migration-safety.ts';
import { personalFinalMigrationHashes } from './reviewed-personal-final-migrations.ts';

/** Synthetic M131 predecessor only; never resets a configured database. */
export async function verifyPersonalFinalUpgrade() {
  const box = await migrationSandbox(process.env);
  const root = fs.mkdtempSync(path.resolve('.tools/personal-final-upgrade-'));
  const migrations = path.join(root, 'migrations');
  fs.mkdirSync(migrations);
  fs.copyFileSync(
    'prisma/migrations/migration_lock.toml',
    path.join(migrations, 'migration_lock.toml'),
  );
  const config = path.join(root, 'prisma.config.ts');
  fs.writeFileSync(
    config,
    `import{defineConfig}from'prisma/config';export default defineConfig({schema:${JSON.stringify(path.resolve('prisma/schema.prisma').replaceAll('\\', '/'))},migrations:{path:${JSON.stringify(migrations.replaceAll('\\', '/'))}},datasource:{url:process.env.DATABASE_URL!}});`,
  );
  const copy = (name: string) =>
    fs.cpSync(
      path.join('prisma/migrations', name),
      path.join(migrations, name),
      { recursive: true },
    );
  const deploy = () => {
    const r = spawnSync(
      process.execPath,
      [
        'node_modules/prisma/build/index.js',
        'migrate',
        'deploy',
        '--config',
        config,
      ],
      { env: { ...process.env, DATABASE_URL: box.url }, encoding: 'utf8' },
    );
    assert.equal(
      r.status,
      0,
      'Personal final fixture migration failed; credentials withheld',
    );
  };
  try {
    reviewMigrations()
      .filter((n) => n < '202612070132')
      .forEach(copy);
    deploy();
    const user = randomUUID(),
      space = randomUUID(),
      other = randomUUID(),
      otherSpace = randomUUID(),
      label = randomUUID(),
      file = randomUUID(),
      capture = randomUUID(),
      ticket = randomUUID(),
      report = randomUUID(),
      queue = randomUUID();
    for (const [id, sid] of [
      [user, space],
      [other, otherSpace],
    ]) {
      await box.query(
        `INSERT INTO "User"(id,name,email,"emailVerified","updatedAt")VALUES($1,'Synthetic predecessor',$2,true,now())`,
        [id, id + '@example.test'],
      );
      await box.query(
        `INSERT INTO "Space"(id,"ownerUserId","updatedAt")VALUES($1,$2,now())`,
        [sid, id],
      );
      await box.query(
        `INSERT INTO "UserSettings"("userId",locale,revision,"updatedAt")VALUES($1,'fa',9,now())`,
        [id],
      );
    }
    await box.query(
      `INSERT INTO "Label"(id,"spaceId",name,"updatedAt")VALUES($1,$2,'Historical label',now())`,
      [label, space],
    );
    await box.query(
      `INSERT INTO "StoredFile"(id,"spaceId","ownerUserId","objectKey",filename,"mimeType","expectedSize","uploadExpiresAt","updatedAt")VALUES($1,$2,$3,$4,'fixture.wav','audio/wav',1,now()+interval '1 day',now())`,
      [file, space, user, randomUUID()],
    );
    await box.query(
      `INSERT INTO "CaptureItem"(id,"spaceId","createdByUserId",type,text,"voiceFileId","updatedAt")VALUES($1,$2,$3,'VOICE_MEMO','',$4,now())`,
      [capture, space, user, file],
    );
    await box.query(`INSERT INTO "SupportQueue"(id,name)VALUES($1,$2)`, [
      queue,
      'Synthetic ' + queue,
    ]);
    await box.query(
      `INSERT INTO "SupportTicket"(id,"ownerUserId","queueId",subject,category,"slaDueAt")VALUES($1,$2,$3,'Historical ticket','Unclassified legacy value',now()+interval '1 day')`,
      [ticket, user, queue],
    );
    await box.query(
      `INSERT INTO "ModerationCase"(id,"reporterUserId","targetUserId","sourceKind",category,description,"dedupHash")VALUES($1,$2,$3,'ACCOUNT','Unclassified historical reason','Private fixture',$4)`,
      [report, user, other, 'a'.repeat(64)],
    );
    const history = (
      await box.query(
        `SELECT migration_name,checksum FROM "_prisma_migrations" ORDER BY migration_name`,
      )
    ).rows;
    const tables = (
      await box.query(
        `SELECT tablename FROM pg_tables WHERE schemaname=current_schema() AND tablename<>'_prisma_migrations' ORDER BY tablename`,
      )
    ).rows as { tablename: string }[];
    const columns = new Map<string, string>();
    for (const { tablename } of tables)
      columns.set(
        tablename,
        (
          await box.query(
            `SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position`,
            [tablename],
          )
        ).rows
          .map((r) => '"' + r.column_name + '"')
          .join(','),
      );
    const snapshot = async () => {
      const data: Record<string, unknown> = {};
      for (const { tablename } of tables)
        data[tablename] = (
          await box.query(
            `SELECT to_jsonb(t)::text row FROM(SELECT ${columns.get(tablename)} FROM "${tablename}")t ORDER BY 1`,
          )
        ).rows;
      return data;
    };
    const before = await snapshot();
    // Test statement rollback at each boundary, then normal deploy and repeat.
    // Prisma's nontransactional migration interruption still requires operator resolve.
    for (const name of Object.keys(personalFinalMigrationHashes)) {
      const sql = fs.readFileSync(
        path.join('prisma/migrations', name, 'migration.sql'),
        'utf8',
      );
      await assert.rejects(() =>
        box.query(
          `BEGIN; ${sql} DO $$BEGIN RAISE EXCEPTION 'synthetic rollback';END$$; COMMIT;`,
        ),
      );
      await box.query('ROLLBACK');
      assert.deepEqual(await snapshot(), before);
      copy(name);
      deploy();
      assert.deepEqual(await snapshot(), before);
    }
    deploy();
    assert.deepEqual(await snapshot(), before);
    const after = (
      await box.query(
        `SELECT migration_name,checksum FROM "_prisma_migrations" ORDER BY migration_name`,
      )
    ).rows;
    assert.deepEqual(
      after.filter((r) => !(r.migration_name in personalFinalMigrationHashes)),
      history,
    );
    for (const [name, hash] of Object.entries(personalFinalMigrationHashes))
      assert.equal(
        after.find((r) => r.migration_name === name)?.checksum,
        hash,
      );
    assert.deepEqual(
      (
        await box.query(`SELECT color,"archivedAt" FROM "Label" WHERE id=$1`, [
          label,
        ])
      ).rows,
      [{ color: null, archivedAt: null }],
    );
    assert.equal(
      (
        await box.query(
          `SELECT "localeExplicit" FROM "UserSettings" WHERE "userId"=$1`,
          [user],
        )
      ).rows[0].localeExplicit,
      true,
    );
    assert.equal(
      (
        await box.query(
          `SELECT "categoryId" FROM "SupportTicket" WHERE id=$1`,
          [ticket],
        )
      ).rows[0].categoryId,
      null,
    );
    assert.equal(
      (
        await box.query(`SELECT "reasonId" FROM "ModerationCase" WHERE id=$1`, [
          report,
        ])
      ).rows[0].reasonId,
      null,
    );
    await assert.rejects(() =>
      box.query(`UPDATE "Label" SET color='red' WHERE id=$1`, [label]),
    );
    await assert.rejects(() =>
      box.query(
        `INSERT INTO "CaptureVoiceCleanup"(id,"spaceId","captureId","fileId")VALUES($1,$2,$3,$4)`,
        [randomUUID(), otherSpace, capture, file],
      ),
    );
    await box.query(
      `UPDATE "CaptureItem" SET "voiceFileId"=NULL,"voiceDetachedAt"=now() WHERE id=$1`,
      [capture],
    );
    const operation = randomUUID();
    await box.query(
      `INSERT INTO "CaptureVoiceCleanup"(id,"spaceId","captureId","fileId")VALUES($1,$2,$3,$4)`,
      [operation, space, capture, file],
    );
    await assert.rejects(() =>
      box.query(`UPDATE "CaptureVoiceCleanup" SET attempts=6 WHERE id=$1`, [
        operation,
      ]),
    );
    process.stdout.write(
      `PASS: M132-M135 preserve ${tables.length} M131 datasets and ${history.length} migration checksums; legacy strings/defaults, scoped voice constraints, transaction rollback, deploy/resume/repeat.\n`,
    );
  } finally {
    await box.close();
  }
}
