import { verifyPersonalFinalUpgrade } from '../testing/personal-final-upgrade.ts';
import { verifyRegistrationEmailUpgrade } from '../testing/registration-email-upgrade.ts';
import { verifyAdminP7Upgrade } from '../testing/admin-p7-upgrade.ts';
import { verifyAdminP6Upgrade } from '../testing/admin-p6-upgrade.ts';
import { verifyAdminP5Upgrade } from '../testing/admin-p5-upgrade.ts';
import { verifyAdminP4Upgrade } from '../testing/admin-p4-upgrade.ts';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isolatedTestDatabaseUrl } from '../testing/test-database.ts';
import { migrationSandbox } from '../testing/migration-sandbox.ts';
import { reviewMigrations } from '../testing/migration-safety.ts';
import { verifySharedKernelUpgrade } from '../testing/shared-kernel-upgrade.ts';
import { verifyCollaborationUpgrade } from '../testing/collaboration-upgrade.ts';
import { verifyProjectUpgrade } from '../testing/project-upgrade.ts';
import { verifyAdminP3Upgrade } from '../testing/admin-p3-upgrade.ts';
import { verifyClientBackendUpgrade } from '../testing/client-backend-upgrade.ts';

const names = reviewMigrations();
const url = isolatedTestDatabaseUrl(process.env);
function migrate(
  databaseUrl: string,
  command: string,
  config = 'prisma.config.ts',
) {
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/prisma/build/index.js',
      'migrate',
      command,
      '--config',
      config,
    ],
    { env: { ...process.env, DATABASE_URL: databaseUrl }, encoding: 'utf8' },
  );
  if (result.status !== 0)
    throw new Error(
      `Isolated migration ${command} failed; credentials withheld.`,
    );
}
// Never reset the configured database. Validate deployed history and replay safety.
for (const command of ['deploy', 'status']) migrate(url, command);

let sandbox = await migrationSandbox(process.env);
try {
  migrate(sandbox.url, 'deploy');
  const emptyTables = (
    await sandbox.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename`,
    )
  ).rows;
  // Six P0 Admin identity/audit tables and three P1 bulk/receipt/delivery tables.
  assert.equal(emptyTables.length, 443); // Diagnostics adds one metadata-only email observation table
  // Required reset capability is restricted to this disposable, newly-created namespace.
  await sandbox.close();
  sandbox = await migrationSandbox(process.env);
  const folder = path.resolve('.tools/migration-check-' + randomUUID());
  const migrations = path.join(folder, 'migrations');
  fs.mkdirSync(migrations, { recursive: true });
  for (const name of names.slice(
    0,
    names.indexOf('202610280013_p1_09_finance'),
  ))
    fs.cpSync(
      path.join('prisma/migrations', name),
      path.join(migrations, name),
      { recursive: true },
    );
  fs.copyFileSync(
    'prisma/migrations/migration_lock.toml',
    path.join(migrations, 'migration_lock.toml'),
  );
  const config = path.join(folder, 'prisma.config.ts');
  fs.writeFileSync(
    config,
    `import { defineConfig } from 'prisma/config';\nexport default defineConfig({schema:${JSON.stringify(path.resolve('prisma/schema.prisma'))},migrations:{path:${JSON.stringify(migrations)}},datasource:{url:process.env.DATABASE_URL!}});\n`,
  );
  migrate(sandbox.url, 'deploy', config);
  const id = randomUUID();
  await sandbox.query(
    `INSERT INTO "User" (id,name,email,"emailVerified","updatedAt") VALUES ($1,'Migration fixture','migration@example.test',true,now());`,
    [id],
  );
  const spaceId = randomUUID();
  const eventId = randomUUID();
  const auditId = randomUUID();
  const historicalSignIn = randomUUID();
  await sandbox.query(
    `INSERT INTO "Space" (id,"ownerUserId","updatedAt") VALUES ($1,$2,now())`,
    [spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "OutboxEvent" (id,type,version,"aggregateId","spaceId",payload,"correlationId") VALUES ($1,'account.timezone_changed',1,$2,$3,'{}',$4)`,
    [eventId, id, spaceId, randomUUID()],
  );
  await sandbox.query(
    `INSERT INTO "SecurityAuditEvent" (id,action,outcome,"actorUserId","requestId","correlationId") VALUES ($1,'ACCOUNT_SETTINGS_UPDATE','SUCCEEDED',$2,$3,$4)`,
    [auditId, id, randomUUID(), randomUUID()],
  );
  await sandbox.query(
    `INSERT INTO "SecurityAuditEvent" (id,action,outcome,"actorUserId","requestId","correlationId") VALUES ($1,'AUTH_SIGN_IN','DENIED',$2,$3,$4)`,
    [historicalSignIn, id, randomUUID(), randomUUID()],
  );
  await sandbox.query(
    `INSERT INTO "IdempotencyRecord" (id,"actorUserId","spaceId",operation,"keyHash",fingerprint,"resultId","statusCode","expiresAt",result) VALUES ($1,$2,$3,'migration.fixture',$4,$5,$6,200,now()+interval '1 day','{"fixture":true}')`,
    [randomUUID(), id, spaceId, 'a'.repeat(64), 'b'.repeat(64), eventId],
  );
  await sandbox.query(
    `INSERT INTO "UserSettings" ("userId",locale,timezone,revision,"updatedAt") VALUES ($1,'fa','Asia/Tehran',7,now())`,
    [id],
  );
  const storedFileId = randomUUID();
  await sandbox.query(
    `INSERT INTO "StoredFile" (id,"spaceId","ownerUserId","objectKey",filename,"mimeType","expectedSize","actualSize",sha256,status,revision,"uploadExpiresAt","updatedAt","completedAt") VALUES ($1,$2,$3,$4,'upgrade fixture.txt','text/plain',7,7,$5,'READY',4,now()+interval '1 day',now(),now())`,
    [storedFileId, spaceId, id, randomUUID(), 'c'.repeat(64)],
  );
  const taskId = randomUUID(),
    checklistId = randomUUID();
  await sandbox.query(
    `INSERT INTO "Task" (id,"spaceId","createdByUserId",title,status,revision,"updatedAt") VALUES ($1,$2,$3,'Previous schema Task','OPEN',3,now())`,
    [taskId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "TaskChecklistItem" (id,"spaceId","taskId",title,position,"updatedAt") VALUES ($1,$2,$3,'Preserved checklist',0,now())`,
    [checklistId, spaceId, taskId],
  );
  await sandbox.query(
    `INSERT INTO "TaskAttachment" ("spaceId","taskId","fileId") VALUES ($1,$2,$3)`,
    [spaceId, taskId, storedFileId],
  );
  await sandbox.query(
    `INSERT INTO "TaskChange" (id,"spaceId","taskId","actorUserId",kind,fields,"previousRevision",revision,"beforeStatus","afterStatus","beforePriority","afterPriority") VALUES ($1,$2,$3,$4,'UPDATED',ARRAY['title'],2,3,'OPEN','OPEN','NONE','NONE')`,
    [randomUUID(), spaceId, taskId, id],
  );
  const labelId = randomUUID();
  await sandbox.query(
    `INSERT INTO "Label" (id,"spaceId",name,revision,"updatedAt") VALUES ($1,$2,'Preserved label',2,now())`,
    [labelId, spaceId],
  );
  await sandbox.query(
    `INSERT INTO "TaskLabel" ("spaceId","taskId","labelId") VALUES ($1,$2,$3)`,
    [spaceId, taskId, labelId],
  );
  const masterId = randomUUID(),
    seriesId = randomUUID(),
    occurrenceId = randomUUID(),
    templateId = randomUUID(),
    filterId = randomUUID();
  const definition = {
    version: 1,
    startDate: '2026-10-28',
    endDate: null,
    localTime: '09:00',
    timezone: 'UTC',
    rule: { kind: 'DAILY', interval: 1 },
    exclusionDates: [],
  };
  const template = {
      version: 1,
      task: { title: 'Upgrade template' },
      checklist: [],
    },
    filter = { version: 1, where: { status: 'OPEN' } };
  await sandbox.query(
    `INSERT INTO "Task" (id,"spaceId","createdByUserId",title,"updatedAt") VALUES ($1,$2,$3,'Master fixture',now())`,
    [masterId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "TaskRecurrence" (id,"spaceId","createdByUserId","masterTaskId",definition,"identityTime",revision,"updatedAt") VALUES ($1,$2,$3,$4,$5,'09:00',4,now())`,
    [seriesId, spaceId, id, masterId, JSON.stringify(definition)],
  );
  await sandbox.query(
    `INSERT INTO "TaskOccurrence" (id,"spaceId","seriesId","taskId","recurrenceKey","localDate","localTime",timezone,"scheduledAt",state,revision,"updatedAt") VALUES ($1,$2,$3,$4,'2026-10-28T09:00:00','2026-10-28','09:00','UTC','2026-10-28T09:00:00Z','PENDING',2,now())`,
    [occurrenceId, spaceId, seriesId, taskId],
  );
  await sandbox.query(
    `INSERT INTO "TaskTemplate" (id,"spaceId","createdByUserId",name,"values",revision,"updatedAt") VALUES ($1,$2,$3,'Template fixture',$4,3,now())`,
    [templateId, spaceId, id, JSON.stringify(template)],
  );
  await sandbox.query(
    `INSERT INTO "SavedTaskFilter" (id,"spaceId","createdByUserId",name,query,revision,"updatedAt") VALUES ($1,$2,$3,'Filter fixture',$4,5,now())`,
    [filterId, spaceId, id, JSON.stringify(filter)],
  );
  const dayId = randomUUID(),
    weekId = randomUUID(),
    reviewId = randomUUID(),
    selectionId = randomUUID();
  const availability = {
    version: 1,
    minutesByWeekday: [0, 240, 300, 360, 420, 480, 0],
  };
  await sandbox.query(
    `UPDATE "UserSettings" SET "planningAvailability"=$2 WHERE "userId"=$1`,
    [id, JSON.stringify(availability)],
  );
  await sandbox.query(
    `INSERT INTO "DailyPlan" (id,"spaceId","createdByUserId","localDate",timezone,revision,"updatedAt") VALUES ($1,$2,$3,'2026-10-28','Asia/Tehran',5,now())`,
    [dayId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "DailyPlanItem" (id,"spaceId","planId","localDate","taskId",position,"plannedMinutes","selectedTaskRevision",revision,"updatedAt") VALUES ($1,$2,$3,'2026-10-28',$4,0,45,3,2,now())`,
    [selectionId, spaceId, dayId, taskId],
  );
  await sandbox.query(
    `INSERT INTO "WeeklyPlan" (id,"spaceId","createdByUserId","weekStartDate",timezone,"firstDayOfWeek",revision,"updatedAt") VALUES ($1,$2,$3,'2026-10-26','Asia/Tehran',1,4,now())`,
    [weekId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "PlanningReview" (id,"spaceId","createdByUserId","localDate",kind,timezone,"firstDayOfWeek",reflection,revision,"updatedAt") VALUES ($1,$2,$3,'2026-10-28','EVENING','Asia/Tehran',1,'Preserve private review',3,now())`,
    [reviewId, spaceId, id],
  );
  const calendarId = randomUUID(),
    calendarExceptionId = randomUUID(),
    calendarVersionId = randomUUID(),
    blockId = randomUUID();
  await sandbox.query(
    `INSERT INTO "CalendarEvent" (id,"spaceId","createdByUserId",title,kind,timezone,"startDate","endDate",revision,"updatedAt") VALUES ($1,$2,$3,'Preserved calendar','ALL_DAY','UTC','2026-10-28','2026-10-29',3,now())`,
    [calendarId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "CalendarEvent" (id,"spaceId","createdByUserId",title,kind,timezone,"startDate","endDate",status,"seriesId","recurrenceKey","updatedAt") VALUES ($1,$2,$3,'Preserved exception','ALL_DAY','UTC','2026-10-29','2026-10-30','CANCELED',$4,'2026-10-29T00:00',now())`,
    [calendarExceptionId, spaceId, id, calendarId],
  );
  await sandbox.query(
    `INSERT INTO "EventRecurrence" (id,"spaceId","createdByUserId",title,kind,timezone,"startDate","endDate",revision,"eventId",definition,"identityTime","fromKey","updatedAt") VALUES ($1,$2,$3,'Preserved schedule','ALL_DAY','UTC','2026-10-28','2026-10-29',3,$4,$5,'00:00','2026-10-28T00:00',now())`,
    [
      calendarVersionId,
      spaceId,
      id,
      calendarId,
      JSON.stringify({ ...definition, localTime: '00:00' }),
    ],
  );
  await sandbox.query(
    `INSERT INTO "TimeBlock" (id,"spaceId","createdByUserId",title,kind,timezone,"localStart","localEnd","startAt","endAt","taskId","selectedTaskRevision",revision,"updatedAt") VALUES ($1,$2,$3,'Preserved block','TIMED','UTC','2026-10-28T09:00','2026-10-28T10:00','2026-10-28T09:00Z','2026-10-28T10:00Z',$4,3,2,now())`,
    [blockId, spaceId, id, taskId],
  );
  const habitId = randomUUID(),
    scheduleId = randomUUID(),
    entryId = randomUUID(),
    routineId = randomUUID();
  await sandbox.query(
    `INSERT INTO "Habit" (id,"spaceId","createdByUserId",title,type,unit,purpose,revision,"updatedAt") VALUES ($1,$2,$3,'Preserved habit','QUANTITY','ML','WATER',2,now())`,
    [habitId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "HabitSchedule" (id,"spaceId","habitId",revision,"effectiveFrom",timezone,target,status,definition) VALUES ($1,$2,$3,2,'2024-01-01','UTC',500,'ACTIVE',$4)`,
    [
      scheduleId,
      spaceId,
      habitId,
      JSON.stringify({
        version: 1,
        startDate: '2024-01-01',
        rule: { kind: 'DAILY' },
      }),
    ],
  );
  await sandbox.query(
    `INSERT INTO "HabitEntry" (id,"spaceId","habitId","scheduleId","logicalId","actorUserId",kind,state,"localDate",value,timezone,"recordedTimezone") VALUES ($1,$2,$3,$4,$1,$5,'QUANTITY','RECORDED','2024-01-01',500,'UTC','Asia/Tehran')`,
    [entryId, spaceId, habitId, scheduleId, id],
  );
  await sandbox.query(
    `INSERT INTO "Routine" (id,"spaceId","createdByUserId",title,"updatedAt") VALUES ($1,$2,$3,'Preserved routine',now())`,
    [routineId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "RoutineHabit" ("spaceId","routineId","habitId",position) VALUES ($1,$2,$3,0)`,
    [spaceId, routineId, habitId],
  );
  const areaId = randomUUID(),
    goalId = randomUUID(),
    metricId = randomUUID();
  await sandbox.query(
    `INSERT INTO "LifeArea" (id,"spaceId","createdByUserId",title,"updatedAt") VALUES ($1,$2,$3,'Preserved area',now())`,
    [areaId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "Goal" (id,"spaceId","createdByUserId",title,horizon,timezone,"lifeAreaId","progressMode","updatedAt") VALUES ($1,$2,$3,'Preserved goal','LONG_TERM','Asia/Tehran',$4,'WEIGHTED',now())`,
    [goalId, spaceId, id, areaId],
  );
  await sandbox.query(
    `INSERT INTO "GoalMilestone" (id,"spaceId","goalId",title,position,"updatedAt") VALUES ($1,$2,$3,'Preserved milestone',1,now())`,
    [randomUUID(), spaceId, goalId],
  );
  await sandbox.query(
    `INSERT INTO "GoalMetric" (id,"spaceId","goalId",title,unit,baseline,target,current,contributes,weight,"updatedAt") VALUES ($1,$2,$3,'Preserved measure','COUNT',0,10,5,true,2,now())`,
    [metricId, spaceId, goalId],
  );
  await sandbox.query(
    `INSERT INTO "GoalTaskLink" (id,"spaceId","goalId","taskId","selectedSourceRevision","updatedAt") VALUES ($1,$2,$3,$4,3,now())`,
    [randomUUID(), spaceId, goalId, taskId],
  );
  await sandbox.query(
    `INSERT INTO "GoalHabitLink" (id,"spaceId","goalId","habitId","selectedSourceRevision","from","to","updatedAt") VALUES ($1,$2,$3,$4,2,'2024-01-01','2024-01-02',now())`,
    [randomUUID(), spaceId, goalId, habitId],
  );
  await sandbox.query(
    `INSERT INTO "GoalReview" (id,"spaceId","goalId",kind,reflection,snapshot) VALUES ($1,$2,$3,'SNAPSHOT',null,$4)`,
    [
      randomUUID(),
      spaceId,
      goalId,
      JSON.stringify({
        ruleVersion: 1,
        goalId,
        goalRevision: 1,
        mode: 'WEIGHTED',
        timezone: 'Asia/Tehran',
        computedAt: '2026-10-28T00:00:00Z',
        rawPercentage: '50',
        percentage: '50',
        weightSum: '2',
        reason: 'CALCULATED',
        sources: [],
      }),
    ],
  );
  const focusId = randomUUID(),
    timeId = randomUUID();
  await sandbox.query(
    `INSERT INTO "FocusSession" (id,"logicalId","spaceId","createdByUserId",revision,current,"recordedAt",timezone,title,mode,state,action,"taskId","selectedTaskRevision") VALUES ($1,$1,$2,$3,1,true,now(),'UTC','Preserved focus','STOPWATCH','IDLE','CREATE',$4,3)`,
    [focusId, spaceId, id, taskId],
  );
  await sandbox.query(
    `INSERT INTO "TimeEntry" (id,"logicalId","spaceId","createdByUserId",revision,current,"recordedAt",timezone,kind,state,"startAt","endAt",note,"taskId","selectedTaskRevision") VALUES ($1,$1,$2,$3,1,true,now(),'UTC','MANUAL','RECORDED','2024-01-01T10:00Z','2024-01-01T11:00Z','Preserved work',$4,3)`,
    [timeId, spaceId, id, taskId],
  );

  const folderId = randomUUID(),
    noteId = randomUUID(),
    journalId = randomUUID(),
    moodId = randomUUID(),
    captureId = randomUUID();
  await sandbox.query(
    `INSERT INTO "NoteFolder" (id,"spaceId","createdByUserId",title,"updatedAt") VALUES ($1,$2,$3,'Preserved private folder',now())`,
    [folderId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "Note" (id,"logicalId","spaceId","createdByUserId",title,content,"recordedAt","folderId","taskId","goalId") VALUES ($1,$1,$2,$3,'Preserved note','Private source text',now(),$4,$5,$6)`,
    [noteId, spaceId, id, folderId, taskId, goalId],
  );
  await sandbox.query(
    `INSERT INTO "JournalEntry" (id,"logicalId","spaceId","createdByUserId",title,content,"recordedAt",kind,"localDate",timezone) VALUES ($1,$1,$2,$3,'Preserved journal','Private reflection',now(),'CHECK_IN','2024-02-29','America/New_York')`,
    [journalId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "MoodEntry" (id,"logicalId","spaceId","createdByUserId",mood,energy,note,"recordedAt","localDate",timezone,"journalEntryId") VALUES ($1,$1,$2,$3,4,3,'Private subjective entry',now(),'2024-02-29','America/New_York',$4)`,
    [moodId, spaceId, id, journalId],
  );
  await sandbox.query(
    `INSERT INTO "CaptureItem" (id,"spaceId","createdByUserId",type,text,"updatedAt") VALUES ($1,$2,$3,'EXPENSE','Retained private expense draft',now())`,
    [captureId, spaceId, id],
  );

  // Preserve every earlier fixture, then seed P1-09 before applying P1-10.
  for (const name of names.slice(
    names.indexOf('202610280013_p1_09_finance'),
    names.indexOf('202610290001_p1_10_notifications'),
  ))
    fs.cpSync(
      path.join('prisma/migrations', name),
      path.join(migrations, name),
      { recursive: true },
    );
  migrate(sandbox.url, 'deploy', config);
  const accountId = randomUUID(),
    categoryId = randomUUID(),
    transactionId = randomUUID(),
    budgetId = randomUUID(),
    billId = randomUUID(),
    savingsId = randomUUID();
  await sandbox.query(
    `INSERT INTO "FinancialAccount" (id,"spaceId","createdByUserId",name,currency,scale,"updatedAt") VALUES ($1,$2,$3,'Preserved account','USD',2,now())`,
    [accountId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "FinanceCategory" (id,"spaceId","createdByUserId",name,kind,"updatedAt") VALUES ($1,$2,$3,'Preserved category','EXPENSE',now())`,
    [categoryId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "Transaction" (id,"spaceId","createdByUserId",type,"occurredAt","localDate",timezone,note,"sourceCaptureId","updatedAt") VALUES ($1,$2,$3,'EXPENSE','2024-02-29T12:00:00Z','2024-02-29','UTC','Preserved exact ledger',$4,now())`,
    [transactionId, spaceId, id, captureId],
  );
  await sandbox.query(
    `INSERT INTO "TransactionPosting" (id,"spaceId","transactionId","accountId",currency,scale,amount,role,"categoryId") VALUES ($1,$2,$3,$4,'USD',2,-12.34,'EXPENSE',$5)`,
    [randomUUID(), spaceId, transactionId, accountId, categoryId],
  );
  await sandbox.query(
    `UPDATE "CaptureItem" SET "targetTransactionId"=$2,state='TRIAGED' WHERE id=$1`,
    [captureId, transactionId],
  );
  const fxId = randomUUID(),
    destinationId = randomUUID();
  await sandbox.query(
    `INSERT INTO "FinancialAccount" (id,"spaceId","createdByUserId",name,currency,scale,"updatedAt") VALUES ($1,$2,$3,'Preserved EUR','EUR',2,now())`,
    [destinationId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "Transaction" (id,"spaceId","createdByUserId",type,"occurredAt","localDate",timezone,"updatedAt") VALUES ($1,$2,$3,'TRANSFER','2024-02-29T12:00:00Z','2024-02-29','UTC',now())`,
    [fxId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "TransactionPosting" (id,"spaceId","transactionId","accountId",currency,scale,amount,role) VALUES ($1,$2,$3,$4,'USD',2,-10,'TRANSFER_OUT'),($5,$2,$3,$6,'EUR',2,9,'TRANSFER_IN')`,
    [randomUUID(), spaceId, fxId, accountId, randomUUID(), destinationId],
  );
  await sandbox.query(
    `INSERT INTO "ExchangeRateSnapshot" (id,"spaceId","transactionId","sourceCurrency","destinationCurrency",rate,"conversionDate") VALUES ($1,$2,$3,'USD','EUR',0.9,'2024-02-29')`,
    [randomUUID(), spaceId, fxId],
  );
  await sandbox.query(
    `INSERT INTO "Budget" (id,"spaceId","createdByUserId",name,currency,scale,"limit",period,timezone,calendar,"firstDayOfWeek","updatedAt") VALUES ($1,$2,$3,'Preserved budget','USD',2,100,'MONTHLY','UTC','GREGORIAN',1,now())`,
    [budgetId, spaceId, id],
  );
  await sandbox.query(
    `INSERT INTO "BudgetPeriod" (id,"spaceId","createdByUserId","budgetId","startDate","endDate","startAt","endAt",timezone,calendar,"firstDayOfWeek",currency,scale,"limit","updatedAt") VALUES ($1,$2,$3,$4,'2024-02-01','2024-03-01','2024-02-01T00:00:00Z','2024-03-01T00:00:00Z','UTC','GREGORIAN',1,'USD',2,100,now())`,
    [randomUUID(), spaceId, id, budgetId],
  );
  await sandbox.query(
    `INSERT INTO "Bill" (id,"logicalId","spaceId","createdByUserId","effectiveFrom",name,"accountId",type,amount,currency,scale,"dueDate",timezone,"updatedAt") VALUES ($1,$1,$2,$3,'2024-02-01','Preserved bill',$4,'EXPENSE',12.34,'USD',2,'2024-02-29','UTC',now())`,
    [billId, spaceId, id, accountId],
  );
  await sandbox.query(
    `INSERT INTO "SavingsGoal" (id,"logicalId","spaceId","createdByUserId",name,currency,scale,target,mode,"manualAmount","updatedAt") VALUES ($1,$1,$2,$3,'Preserved savings','USD',2,100,'MANUAL',25.50,now())`,
    [savingsId, spaceId, id],
  );
  // Upgrade from the actual P1-11 boundary, preserving consumer progress too.
  for (const name of names.slice(
    names.indexOf('202610290001_p1_10_notifications'),
    names.indexOf('20261029001200_personal_data_lifecycle_and_sync'),
  ))
    fs.cpSync(
      path.join('prisma/migrations', name),
      path.join(migrations, name),
      { recursive: true },
    );
  migrate(sandbox.url, 'deploy', config);
  await sandbox.query(
    'UPDATE "OutboxEvent" SET "notificationAttempts"=2,"notificationHandledAt"=now() WHERE id=$1',
    [eventId],
  );
  await sandbox.query(
    'UPDATE "UserSettings" SET "rewardsEnabled"=true,"rewardsEnabledSince"=$2 WHERE "userId"=$1',
    [id, '2024-01-01T00:00:00Z'],
  );
  await sandbox.query(
    'INSERT INTO "XpLedger" (id,"spaceId","sourceEventId","rewardKey",kind,points) VALUES ($1,$2,$3,$4,\'TASK\',10)',
    [randomUUID(), spaceId, eventId, 'task:' + taskId],
  );
  await sandbox.query(
    'INSERT INTO "AchievementUnlock" (id,"spaceId","definitionId") VALUES ($1,$2,$3)',
    [randomUUID(), spaceId, '11000000-0000-4000-8000-000000000001'],
  );
  const preservedTables = [
    'AchievementDefinition',
    'AchievementUnlock',
    'XpLedger',
    'Reminder',
    'Notification',
    'NotificationDelivery',
    'NotificationPreference',
    'PushSubscription',
    'User',
    'AuthAccount',
    'AuthSession',
    'AuthVerification',
    'Space',
    'UserSettings',
    'StoredFile',
    'Task',
    'TaskChecklistItem',
    'TaskAttachment',
    'TaskChange',
    'Label',
    'TaskLabel',
    'TaskRecurrence',
    'TaskOccurrence',
    'TaskTemplate',
    'SavedTaskFilter',
    'DailyPlan',
    'DailyPlanItem',
    'WeeklyPlan',
    'PlanningReview',
    'CalendarEvent',
    'EventRecurrence',
    'TimeBlock',
    'Habit',
    'HabitSchedule',
    'HabitEntry',
    'Routine',
    'RoutineHabit',
    'LifeArea',
    'Goal',
    'GoalMilestone',
    'GoalMetric',
    'GoalTaskLink',
    'GoalHabitLink',
    'GoalReview',
    'FocusSession',
    'TimeEntry',
    'Note',
    'NoteFolder',
    'JournalEntry',
    'MoodEntry',
    'CaptureItem',
    'FinancialAccount',
    'FinanceCategory',
    'Transaction',
    'TransactionPosting',
    'ExchangeRateSnapshot',
    'Budget',
    'BudgetPeriod',
    'Bill',
    'SavingsGoal',
    'SecurityAuditEvent',
    'OutboxEvent',
    'IdempotencyRecord',
  ];
  const beforeSnapshots = new Map<string, unknown>();
  const preservedColumns = new Map<string, string>();
  for (const table of preservedTables) {
    const columns = (
      await sandbox.query(
        'SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position',
        [table],
      )
    ).rows;
    assert.ok(columns.length > 0, `Existing columns for ${table}`);
    preservedColumns.set(
      table,
      columns.map((c) => '"' + c.column_name + '"').join(','),
    );
  }
  for (const table of preservedTables)
    beforeSnapshots.set(
      table,
      (
        await sandbox.query(
          `SELECT to_jsonb(t) AS row FROM (SELECT ${preservedColumns.get(table)} FROM "${table}") t ORDER BY to_jsonb(t)::text`,
        )
      ).rows,
    );
  migrate(sandbox.url, 'deploy');
  migrate(sandbox.url, 'status');
  migrate(sandbox.url, 'deploy');
  for (const table of preservedTables)
    assert.deepEqual(
      (
        await sandbox.query(
          `SELECT to_jsonb(t) AS row FROM (SELECT ${preservedColumns.get(table)} FROM "${table}") t ORDER BY to_jsonb(t)::text`,
        )
      ).rows,
      beforeSnapshots.get(table),
      `Preserved ${table} rows`,
    );
  const settings = (
    await sandbox.query(
      `SELECT locale,timezone,revision FROM "UserSettings" WHERE "userId"=$1`,
      [id],
    )
  ).rows;
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT "estimatedMinutes",important,urgent FROM "Task" WHERE id=$1`,
        [taskId],
      )
    ).rows,
    [{ estimatedMinutes: null, important: null, urgent: null }],
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT "productivityFields" FROM "SecurityAuditEvent" WHERE id=$1`,
        [auditId],
      )
    ).rows,
    [{ productivityFields: [] }],
  );
  assert.deepEqual(settings, [
    { locale: 'fa', timezone: 'Asia/Tehran', revision: 7 },
  ]);
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT source,category,action,outcome,reason,"actorId" FROM "AdminAuditEvidence" WHERE "eventId" IN ($1,$2)`,
        [historicalSignIn, auditId],
      )
    ).rows,
    [
      {
        source: 'USER_SECURITY',
        category: 'SECURITY',
        action: 'AUTH_SIGN_IN',
        outcome: 'DENIED',
        reason: null,
        actorId: id,
      },
    ],
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT "planningAvailability" FROM "UserSettings" WHERE "userId"=$1`,
        [id],
      )
    ).rows[0].planningAvailability,
    availability,
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT definition,revision FROM "TaskRecurrence" WHERE id=$1`,
        [seriesId],
      )
    ).rows,
    [{ definition, revision: 4 }],
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT "taskId",state,revision FROM "TaskOccurrence" WHERE id=$1`,
        [occurrenceId],
      )
    ).rows,
    [{ taskId, state: 'PENDING', revision: 2 }],
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT "values",revision FROM "TaskTemplate" WHERE id=$1`,
        [templateId],
      )
    ).rows,
    [{ values: template, revision: 3 }],
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT query,revision FROM "SavedTaskFilter" WHERE id=$1`,
        [filterId],
      )
    ).rows,
    [{ query: filter, revision: 5 }],
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT result FROM "IdempotencyRecord" WHERE "actorUserId"=$1`,
        [id],
      )
    ).rows,
    [{ result: { fixture: true } }],
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT title,status,revision FROM "Task" WHERE id=$1`,
        [taskId],
      )
    ).rows,
    [{ title: 'Previous schema Task', status: 'OPEN', revision: 3 }],
  );
  assert.equal(
    (
      await sandbox.query(`SELECT title FROM "TaskChecklistItem" WHERE id=$1`, [
        checklistId,
      ])
    ).rows[0].title,
    'Preserved checklist',
  );
  assert.equal(
    (
      await sandbox.query(
        `SELECT "fileId" FROM "TaskAttachment" WHERE "taskId"=$1`,
        [taskId],
      )
    ).rows[0].fileId,
    storedFileId,
  );
  assert.equal(
    (await sandbox.query(`SELECT id FROM "OutboxEvent" WHERE id=$1`, [eventId]))
      .rows[0].id,
    eventId,
  );
  assert.equal(
    (
      await sandbox.query(
        `SELECT "resourceId" FROM "SecurityAuditEvent" WHERE id=$1`,
        [auditId],
      )
    ).rows[0].resourceId,
    null,
  );
  assert.equal(
    (
      await sandbox.query(
        `SELECT "resultId" FROM "IdempotencyRecord" WHERE "actorUserId"=$1`,
        [id],
      )
    ).rows[0].resultId,
    eventId,
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT status,revision,"actualSize" FROM "StoredFile" WHERE id=$1`,
        [storedFileId],
      )
    ).rows,
    [{ status: 'READY', revision: 4, actualSize: 7 }],
  );
  assert.deepEqual(
    (
      await sandbox.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename`,
      )
    ).rows,
    emptyTables,
  );
  const history = await sandbox.query(
    `SELECT count(*)::int AS count FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  assert.equal(history.rows[0].count, names.length);
  process.stdout.write(
    'PASS: additive review, existing history/status, empty schema, independent disposable schemas, prior-schema upgrade with preserved data, repeat deploy. Configured databases never reset.\n',
  );
} finally {
  await sandbox.close();
}
await verifySharedKernelUpgrade(names);
await verifyCollaborationUpgrade(names);
await verifyProjectUpgrade(names);
await verifyAdminP3Upgrade();
await verifyClientBackendUpgrade();
await verifyAdminP4Upgrade();

await verifyAdminP5Upgrade();

await verifyAdminP6Upgrade();

await verifyAdminP7Upgrade();

await verifyRegistrationEmailUpgrade();

await verifyPersonalFinalUpgrade();
