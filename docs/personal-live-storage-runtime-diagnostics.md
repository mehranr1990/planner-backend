# Personal live storage runtime diagnostics

Prepared 2026-12-12 (Asia/Tehran). **Operator reference; production results supplied
by the owner. This agent did not execute production diagnostics.**
Only read-only diagnostics are authorized. Run on the Docker host with its existing
authorized Docker context and operator environment file. Do not copy credentials,
full environment dumps, raw request bodies, storage keys, private paths or signed
URLs into a report. Do not run compose config (it expands secrets), startup,
restart, migrate, rescan, reconcile, cleanup, backup or restore commands.

Owner-supplied production evidence now correlates both request IDs with
`Business file content refused by malware scan`, verdict UNAVAILABLE (Support
500, Voice 503). Owner also reports API/DB/proxy/web/scanner healthy, worker
running, scanner FailingStreak=0 and internal ready HTTP 200/database up.
This establishes the shared scan refusal, not its underlying cause. The commands
below remain unexecuted against deployment by this agent.

### Completed production scanner probes supplied by owner

On 2026-12-12 the owner returned the production read-only probe results for **both
API and worker**: provider clamav, host clamav, port 3310, timeout 30000 ms,
maximum bytes 67108864; shared network `mehran-planner_scanner`; DNS PASS;
PING PONG; VERSION `ClamAV 1.4.3/28208/Fri Dec 11 06:28:04 2026`;
signature parser successful, age 25.9 hours against 48 allowed, usable=true;
actual deployed adapter-scan **CLEAN**. API and ClamAV healthy; worker running
with one recorded restart. **Current end-to-end scanner availability confirmed
by owner-supplied runtime evidence.** The restart's timing/cause and worker
heartbeat/queue completion are not established by that count.

Do not change this working scanner configuration. Preserve the earlier correlated
UNAVAILABLE warnings; today's CLEAN probe does not establish their historical
network/signature cause or any power-loss relationship. The authorized
Client-session synthetic upload/completion/cleanup recheck was subsequently accepted
by the owner as recorded below; no infrastructure repair is indicated.

### Final owner-supplied physical-cleanup acceptance

Both API and worker independently verified the new synthetic Voice file
`2f88a34f-41db-4fc2-99fa-d6a587a17c19`: DELETED, actualSize=3244, hash matches,
hash-bound ClamAV 1.4.3/28208 scan, deletedAt=2026-12-12T08:36:22.969Z,
purgedAt=2026-12-12T08:36:22.984Z, no physical blob (ENOENT), no remaining
Capture reference. Receipt `4c3b2eb9-cc2c-4fa0-975e-09e9b02d1f9a` is COMPLETED,
attempts=1, failureCode=null, completedAt=2026-12-12T08:36:22.997Z.
Both returned `new-file-physical-cleanup-acceptance: pass=true`.

Support evidence `ee79a5b4-bcf3-4563-a490-8bd5c9c7a4ee` is ATTACHED, 50 bytes,
hash-matching, with actual ClamAV scan confirmed. The historical failed Voice
record remains preserved. The owner closes current Storage runtime acceptance
and approves publication. Historical UNAVAILABLE cause and exact deployed image/
migration-ledger provenance remain separate limitations; do not infer them from
these successful current checks. Retain the procedures below as reference only.

## UNAVAILABLE decision paths in the reviewed source

ClamAvScanner returns this verdict through exactly these branches:

1. A socket error **before** its connect event, on either VERSION or INSTREAM.
   DNS failure, refused connection, missing route or another pre-connect socket
   error can reach this branch. The adapter discards errno and host details.
2. VERSION parsing returns null: response lacks the database version/date, does
   not match `ClamAV engine/database/weekday Mon day HH:mm:ss year`, or its
   case-sensitive month is unrecognized. NUL-delimited VERSION transport must
   succeed first. Inspect the exact bounded VERSION reply, not PING alone.
3. Parsed signature date is older than MALWARE_SIGNATURE_MAX_AGE_HOURS relative
   to the API process clock. A healthy up-to-date daemon process can have stale
   signatures; inspect freshclam results and UTC clock/date. Freshness is cached
   for at most 60 seconds and never beyond the allowed database age. A fresh
   cached verdict skips VERSION, but INSTREAM must still connect for every scan.

DisabledMalwareScanner also returns UNAVAILABLE. With the reviewed configuration
factory it is selected only when MALWARE_SCANNER=disabled, which BusinessFileStorage
blocks before scan with 403. Thus it does not explain the correlated scan warning
under the current unmodified wiring. Verify actual image/provider before excluding
deployment drift; do not assume a test provider is installed.

Other outcomes are distinct: exchange timer expiry -> TIMEOUT; post-connect
socket error/early close, caller abort, oversized/unknown protocol response,
write/stream error or size mismatch -> ERROR; admission/scan limits -> LIMIT;
positive detection -> INFECTED. A missing root, DB error or later worker failure
does not itself generate this scanner warning. A TCP connect that hangs until
the timer is TIMEOUT, whereas an immediate pre-connect failure is UNAVAILABLE.

Protocol: private clamd TCP, not HTTP/TLS; `zVERSION` + NUL, then a separate TCP
connection for `zINSTREAM` + NUL, big-endian 32-bit chunk sizes and terminal zero,
with a NUL-terminated reply. CLEAN requires exactly `stream: OK`. TLS/HTTP proxies,
wrong ports or premature closes can fail differently; no such misconfiguration is
established here. Source defaults: host 127.0.0.1, port 3310, timeout 30000 ms,
max bytes 67108864, signatures 48 hours. Deployment overlay overrides host to
`clamav`, enables the provider and joins API/worker to the private scanner network.
Within an API container, 127.0.0.1 normally addresses that API, not ClamAV.

## 1. Identify containers and images

From the deployed backend checkout in PowerShell, use the existing wrapper. Set
PLANNER_ENV_FILE only if the operator already uses a different protected file.
Do not change any Docker configuration to run these checks.

```powershell
docker context show
& .\deploy\planner-compose.ps1 ps --all
$liveContainers = @{}
foreach ($service in @('api', 'worker', 'clamav', 'postgres')) {
  $containerIds = @(& .\deploy\planner-compose.ps1 ps -q $service)
  if ($LASTEXITCODE -ne 0 -or $containerIds.Count -ne 1) {
    throw "Expected one running $service container; inspect context/topology."
  }
  $liveContainers[$service] = $containerIds[0].Trim()
  docker inspect --format '{{.Id}} {{.Image}} {{.Created}} {{.State.Status}} {{.State.StartedAt}} {{.RestartCount}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' $liveContainers[$service]
  $imageId = docker inspect --format '{{.Image}}' $liveContainers[$service]
  docker image inspect --format '{{.Id}} {{json .RepoDigests}} {{index .Config.Labels "org.opencontainers.image.revision"}}' $imageId
}
```

The repository Dockerfile supplies no revision label. Missing labels/digests mean
**unattested**, not baseline matched. Mutable `mehran-planner/api:local` tags and
image creation dates do not identify a source commit. Preserve full image IDs for
API and worker and compare them; include the ClamAV image identity. Link these to
an existing trusted build record with source revision, dirty-tree/patch identity,
Dockerfile/lockfile digests and build context. Host `git rev-parse HEAD` alone
cannot attest the image. Verify that the proxy actually targets this API container
using the operator's existing routing view; do not dump its secret-bearing config.

If provenance is missing, compare hashes of the running compiled storage files
with an independently built, identified reviewed source tree. Partial matching
files support comparison but do not establish the entire release:

```powershell
$artifactProbe = @'
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
for (const name of ['platform/storage/storage.module.js','platform/storage/local-storage.js',
  'platform/storage/file-content-policy.js','platform/storage/clamav-scanner.js',
  'platform/storage/files.service.js','modules/admin-engagement/engagement-evidence.js']) {
  try {const bytes=await fs.readFile('dist/'+name);
    console.log(JSON.stringify({artifact:name,sha256:createHash('sha256').update(bytes).digest('hex')}));}
  catch(e){console.log(JSON.stringify({artifact:name,code:e.code ?? 'ERROR'}));}
}
'@
foreach ($service in @('api','worker')) {
  $artifactProbe | docker exec -i $liveContainers[$service] node --input-type=module -
}
```

## 2. Correlate historical requests without disclosing logs

The retained Client requests started at **2026-12-09T10:29:01.903Z** (Support)
and **2026-12-09T10:29:03.419Z** (Voice). This is a historical window, not today's
container start time. Read bounded logs; publish only the allowlisted fields:

```powershell
$requestIds = @('7f9307e1-5999-4b12-9192-c45089454caa', 'c1747d5d-178c-4563-939a-63199d532018')
$apiLines = @(docker logs --since 2026-12-09T10:27:00Z --until 2026-12-09T10:33:00Z $liveContainers['api'] 2>$null)
if ($LASTEXITCODE -ne 0) { throw 'Docker log read failed; historical correlation unavailable.' }
foreach ($line in $apiLines) {
  try { $entry = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
  if ($entry.req.id -in $requestIds -or $entry.requestId -in $requestIds -or $entry.correlationId -in $requestIds) {
    [pscustomobject]@{
      time = $entry.time; requestId = $entry.req.id
      correlationId = $entry.correlationId; statusCode = $entry.statusCode
      responseStatus = $entry.res.statusCode; verdict = $entry.verdict
      scanRefused = ($entry.msg -eq 'Business file content refused by malware scan')
      requestFailed = ($entry.msg -eq 'Request failed')
    } | ConvertTo-Json -Compress
  }
}
```

No matching records means unavailable historical evidence. Bounded Docker logs
may have rotated (three 10 MB files), or containers may have been replaced.
Consult existing protected archives if available. Do not manufacture a replay
with the old request IDs. Request failed/status alone does not establish cause.
Scanner warnings expose verdicts (`UNAVAILABLE`, `TIMEOUT`, `ERROR`, `LIMIT`,
`INFECTED`); UNAVAILABLE still does not distinguish stale signatures from a
connection failure. LocalFileStorage discards raw filesystem errno, and the global
filter logs only safe status; absence of a scanner warning does not prove a disk
failure. If historical lower-level evidence is absent, exact historical cause may
remain unprovable even after today's prerequisites pass.

For startup/worker status, retain only bounded recognized messages. No raw worker
logs, queue payloads or health-check error text should be shared:

```powershell
$workerMessages = @('Planner notification worker ready','Planner notification worker could not start',
  'Worker queue error; inspect readiness and database health.',
  'Operational reconciliation failed; inspect protected health evidence.',
  'Operational subsystem reconciliation incomplete; inspect protected health evidence.')
docker logs --since 30m $liveContainers['worker'] 2>&1 | ForEach-Object {
  $workerLine = [string]$_
  if ($workerLine.Trim() -in $workerMessages) { $workerLine.Trim() }
}
```

An old ready line is startup evidence only. A 30-minute window without a ready
line may simply exclude startup. Use the advancing heartbeat below for liveness.

## 3. API readiness, private roots and scanner, in both processes

This program reads metadata and sends clamd PING/VERSION only. It never writes a
probe file or submits user bytes. It runs under each container's existing user.
Access checks cannot prove atomic link/fsync support or a successful future write.
Retain raw mount paths only in the operator's restricted workspace.

```powershell
$storageProbe = @'
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import net from 'node:net';
import { lookup } from 'node:dns/promises';
import { signatureTime } from './dist/platform/storage/clamav-scanner.js';
const flags = ['MALWARE_SCANNER','CLAMAV_HOST','CLAMAV_PORT',
  'MALWARE_SCAN_TIMEOUT_MS','MALWARE_SCAN_MAX_BYTES',
  'MALWARE_SIGNATURE_MAX_AGE_HOURS','FILE_MAX_BYTES',
  'FILE_UPLOAD_TIMEOUT_MS','FILE_UPLOAD_TTL_SECONDS','JOBS_SCHEMA'];
console.log(JSON.stringify({kind:'configuration', values:Object.fromEntries(
  flags.map(k=>[k,process.env[k] ?? null]))}));
console.log(JSON.stringify({kind:'identity', uid:process.getuid?.(), gid:process.getgid?.()}));
console.log(JSON.stringify({kind:'clock',utc:new Date().toISOString(),timezone:Intl.DateTimeFormat().resolvedOptions().timeZone}));
const scannerHost=process.env.CLAMAV_HOST ?? '127.0.0.1';
try {const addresses=await lookup(scannerHost,{all:true});
  console.log(JSON.stringify({kind:'scanner-dns',resolved:addresses.length,families:addresses.map(a=>a.family)}));}
catch(e){console.log(JSON.stringify({kind:'scanner-dns',code:e.code ?? 'ERROR'}));}
for (const name of ['STORAGE_ROOT','ERASURE_CONTROL_ROOT','SHARED_CONTROL_ROOT']) {
  try {
    const root=process.env[name];
    if (!root) throw Object.assign(new Error(),{code:'UNCONFIGURED'});
    const s=await fs.lstat(root), c=await fs.statfs(root,{bigint:true});
    let access='OK';
    try { await fs.access(root,constants.R_OK|constants.W_OK|constants.X_OK); }
    catch(e) { access=e.code ?? 'ERROR'; }
    console.log(JSON.stringify({kind:'root',name,directory:s.isDirectory(),
      symlink:s.isSymbolicLink(),uid:s.uid,gid:s.gid,mode:(s.mode&511).toString(8),
      access,freeBytes:String(c.bavail*c.bsize),freeInodes:String(c.ffree)}));
  } catch(e) { console.log(JSON.stringify({kind:'root',name,code:e.code ?? 'ERROR'})); }
}
async function exchange(command) {
  return new Promise(resolve=>{
    let reply=Buffer.alloc(0), done=false;
    const socket=net.createConnection({host:scannerHost,
      port:Number(process.env.CLAMAV_PORT ?? 3310)});
    const finish=value=>{if(done)return;done=true;clearTimeout(timer);socket.destroy();resolve(value);};
    const timer=setTimeout(()=>finish({code:'TIMEOUT'}),5000);
    socket.on('error',e=>finish({code:e.code ?? 'ERROR'}));
    socket.on('close',()=>finish({code:'CLOSED'}));
    socket.on('connect',()=>socket.write('z'+command+'\0'));
    socket.on('data',data=>{reply=Buffer.concat([reply,data]);const end=reply.indexOf(0);
      if(end>=0) finish({reply:reply.toString('utf8',0,end).slice(0,200)});
      else if(reply.length>1024)finish({code:'OVERSIZE_REPLY'});});
  });
}
for(const command of ['PING','VERSION']) {
  const result=await exchange(command);
  console.log(JSON.stringify({kind:'clamd',command,result}));
  if(command==='VERSION' && result.reply) {
    const built=signatureTime(result.reply), maxAge=Number(process.env.MALWARE_SIGNATURE_MAX_AGE_HOURS ?? 48);
    console.log(JSON.stringify({kind:'signature-policy',parsed:built!==null,
      signatureUtc:built===null ? null : new Date(built).toISOString(),
      ageHours:built===null ? null : (Date.now()-built)/3600000,maxAgeHours:maxAge,
      usable:built!==null && Date.now()-built<=maxAge*3600000}));
  }
}
if(process.argv[2]==='api') {
  try {const r=await fetch('http://127.0.0.1:3000/health/ready',
    {signal:AbortSignal.timeout(5000)});
    console.log(JSON.stringify({kind:'api-readiness',status:r.status}));}
  catch {console.log(JSON.stringify({kind:'api-readiness',code:'UNREACHABLE'}));}
}
'@
foreach ($service in @('api','worker')) {
  $storageProbe | docker exec -i $liveContainers[$service] node --input-type=module - $service
}
$apiMounts = (docker inspect $liveContainers['api'] | ConvertFrom-Json)[0].Mounts
$workerMounts = (docker inspect $liveContainers['worker'] | ConvertFrom-Json)[0].Mounts
$scannerNetworks = ((docker inspect $liveContainers['clamav'] | ConvertFrom-Json)[0].NetworkSettings.Networks).PSObject.Properties.Name
foreach ($service in @('api','worker')) {
  $serviceNetworks = ((docker inspect $liveContainers[$service] | ConvertFrom-Json)[0].NetworkSettings.Networks).PSObject.Properties.Name
  [pscustomobject]@{service=$service; sharedScannerNetworks=@($serviceNetworks | Where-Object { $_ -in $scannerNetworks }).Count}
}
foreach ($destination in @('/var/lib/mehran/files','/var/lib/mehran/erasure-control','/var/lib/mehran/shared-control')) {
  $a = $apiMounts | Where-Object Destination -eq $destination
  $w = $workerMounts | Where-Object Destination -eq $destination
  [pscustomobject]@{destination=$destination; apiPresent=($null -ne $a)
    workerPresent=($null -ne $w); apiWritable=$a.RW; workerWritable=$w.RW
    sameSource=($null -ne $a -and $null -ne $w -and $a.Source -eq $w.Source)}
}
```

Compare daemon VERSION signature date in UTC with the **actual** configured max
age (default 48 hours), host/container UTC clocks and freshclam's protected logs.
PING alone proves neither signature freshness nor INSTREAM scanning. Inspect
existing `deploy/clamav/clamd.conf` and mounted configuration locally: StreamMaxLength,
MaxScanSize/MaxFileSize and scan limits must accommodate approved bytes. Record
sanitized freshclam failures, clamd readiness and OOM/restart evidence only.
Never disable freshness or scanning to get a pass. No INSTREAM/EICAR live test is
included in this read-only diagnostic; use a separately authorized synthetic recheck.
Unset environment values require comparison with defaults in the attested image's
environment parser; the probe reports raw allowlisted variables, not parsed config.

For end-to-end scanner availability, query the **deployed adapter** with harmless
in-memory text from both containers. This starts no service and performs no API
upload, database write, file write, cleanup or EICAR test. It uses the attested
image's environment parser and real scanner implementation, with its configured
timeout and signature policy. A new adapter has an empty freshness cache, so it
checks VERSION as well as INSTREAM. It does not reconstruct the old process cache
or prove the December 9 cause.

```powershell
$scanProbe = @'
import { Readable } from 'node:stream';
import { parseEnvironment } from './dist/bootstrap/environment.js';
import { ClamAvScanner } from './dist/platform/storage/clamav-scanner.js';
try {
  const config=parseEnvironment(process.env);
  if(config.MALWARE_SCANNER!=='clamav') {
    console.log(JSON.stringify({kind:'adapter-scan',code:'SCANNER_NOT_CONFIGURED'}));
    process.exitCode=1;
  } else {
    const bytes=Buffer.from('Harmless synthetic Planexa scanner connectivity check.');
    const result=await new ClamAvScanner(config).scan(
      Readable.from([bytes],{objectMode:false}),bytes.length);
    console.log(JSON.stringify({kind:'adapter-scan',verdict:result.verdict,
      ...(result.verdict==='CLEAN' ? {engine:result.engine} : {})}));
    if(result.verdict!=='CLEAN')process.exitCode=1;
  }
} catch {console.log(JSON.stringify({kind:'adapter-scan',code:'PROBE_FAILED'}));process.exitCode=1;}
'@
foreach ($service in @('api','worker')) {
  $scanProbe | docker exec -i $liveContainers[$service] node --input-type=module -
}
```

Interpretation: DNS error -> resolve the configured host/network evidence;
pre-connect errno -> inspect reachability/listener/service network attachment;
PING/VERSION succeeds but signature-policy unusable -> investigate signature/date
format/freshclam/clock; adapter CLEAN -> today's full path works, historical cause
still needs historical evidence; adapter UNAVAILABLE with usable VERSION -> inspect
second-connection failures/intermittence and exact served adapter identity.
The PING/VERSION probe has a five-second diagnostic bound; the actual adapter probe
uses MALWARE_SCAN_TIMEOUT_MS. Do not equate these two timeout windows.

## 4. Read-only database and fixture attestation

This uses the API container's existing pg dependency and database connection
without printing credentials. It sets an explicit read-only transaction. Stop if
the deployed schema differs; do not repair it here. The application schema is
normally public; confirm search_path in the output. No filenames, private bytes,
object keys, hashes of user content or raw database errors are returned.

```powershell
$databaseProbe = @'
import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1,
  connectionTimeoutMillis:5000});
let client;
async function report(kind,sql,args=[]) {
  const {rows}=await client.query(sql,args); console.log(JSON.stringify({kind,rows}));return rows;
}
try {
  client=await pool.connect(); await client.query('BEGIN READ ONLY');
  await client.query("SET LOCAL statement_timeout='10s'");
  await report('database-clock', 'SELECT now() AS utc, current_schema() AS schema');
  await report('migration-ledger', 'SELECT migration_name, checksum, started_at, finished_at, rolled_back_at, applied_steps_count FROM "_prisma_migrations" ORDER BY started_at');
  await report('worker', 'SELECT name,"instanceId","lastSeenAt",extract(epoch FROM now()-"lastSeenAt") AS age_seconds FROM "AdminOperationalHeartbeat" WHERE name=$1',['worker']);
  await report('queue-stamp', 'SELECT obj_description(oid,$2) AS stamp FROM pg_namespace WHERE nspname=$1',[process.env.JOBS_SCHEMA ?? 'planner_jobs','pg_namespace']);
  const schema=process.env.JOBS_SCHEMA ?? 'planner_jobs';
  if(!/^planner_jobs$/.test(schema)) throw Object.assign(new Error(),{code:'REVIEW_QUEUE_SCHEMA'});
  await report('queue-version', 'SELECT version FROM planner_jobs.version');
  await report('file-audit', 'SELECT action,outcome,"resourceId","requestId","occurredAt" FROM "SecurityAuditEvent" WHERE "requestId"=ANY($1::uuid[]) ORDER BY "occurredAt"',
    [['7f9307e1-5999-4b12-9192-c45089454caa','c1747d5d-178c-4563-939a-63199d532018']]);
  await report('storage-policy', 'SELECT section,revision,value FROM "AdminOperationalPolicy" WHERE section=$1',['STORAGE']);
  await report('storage-pressure', 'SELECT id,since FROM "AdminStoragePressure" WHERE id=$1',['storage']);
  const voice=process.argv[2] ?? 'f122a925-915f-4d47-baae-f1ddf3d5b198';
  if(!/^[a-f0-9-]{36}$/i.test(voice)) throw Object.assign(new Error(),{code:'INVALID_FIXTURE_ID'});
  const files=(await client.query('SELECT f.*,s.sha256 AS scan_hash,s.engine AS scan_engine,s."scannedAt" FROM "StoredFile" f LEFT JOIN "StoredFileScan" s ON s."fileId"=f.id WHERE f.id=$1',[voice])).rows;
  for(const f of files) {
    console.log(JSON.stringify({kind:'voice',id:f.id,status:f.status,
      expectedSize:f.expectedSize,actualSize:f.actualSize,
      uploadClaimPresent:f.uploadAttemptId!==null,uploadStartedAt:f.uploadStartedAt,
      uploadExpiresAt:f.uploadExpiresAt,completedAt:f.completedAt,purgedAt:f.purgedAt,
      hashBoundScan:f.sha256!==null && f.sha256===f.scan_hash,scannedAt:f.scannedAt}));
    for(const [kind,name] of [['blob',f.objectKey+'.blob'],
      ...(f.uploadAttemptId ? [['part',f.objectKey+'.'+f.uploadAttemptId+'.part']] : [])]) {
      try {const s=await fs.lstat(path.join(process.env.STORAGE_ROOT,name));
        console.log(JSON.stringify({kind:'voice-object',format:kind,size:s.size,
          regular:s.isFile(),symlink:s.isSymbolicLink(),links:s.nlink}));}
      catch(e){console.log(JSON.stringify({kind:'voice-object',format:kind,code:e.code ?? 'ERROR'}));}
    }
  }
  await report('voice-reference', 'SELECT id,"spaceId" FROM "CaptureItem" WHERE "voiceFileId"=$1',[voice]);
  await report('voice-cleanup', 'SELECT id,"captureId",state,attempts,"nextAt","leaseUntil","failureCode","completedAt" FROM "CaptureVoiceCleanup" WHERE "fileId"=$1',[voice]);
  await report('support-evidence', `SELECT id,state,size,"scanEngine",("ticketId" IS NOT NULL) AS attached_ticket,"createdAt","expiresAt" FROM "P4Evidence"
    WHERE "ticketId"=$1 OR ("ownerUserId"=(SELECT "ownerUserId" FROM "SupportTicket" WHERE id=$1)
      AND "createdAt">=$2::timestamptz AND "createdAt"<$3::timestamptz) ORDER BY "createdAt" LIMIT 101`,
    ['ec7e67d6-25dc-40ca-8cdc-aa6202d6518b','2026-12-09T10:27:00Z','2026-12-09T10:33:00Z']);
  await client.query('ROLLBACK');
} catch(e) {
  console.log(JSON.stringify({kind:'diagnostic-failure',code:e.code ?? 'ERROR'}));
  await client?.query('ROLLBACK').catch(()=>{});process.exitCode=1;
} finally {client?.release();await pool.end();}
'@
$databaseProbe | docker exec -i $liveContainers['api'] node --input-type=module -
```

If the worker heartbeat is older than 180 seconds, source health treats it as
unavailable. Capture a second read at least 30 seconds later: advancing heartbeat
plus startup-ready logs and queue verification support current worker readiness;
they do not prove a cleanup completed. Expected pg-boss: 12.38.0, schema version 46,
stamp `MP-P1-10:pg-boss=12.38.0:version=46:plan-sha256=33395ea7aaf8d17f4eceec23c45fcb6672a278f11d3c1a255d8589491278e238`.
Check queue presence (`planner.outbox`, `planner.delivery`, `planner.sweep`,
`planner.dead`) with existing protected queue views. Never read job payloads.
The Support failed stage can have been swept already; its absence is not success.
No cleanup row is expected for a Voice file never attached/detached from Capture.
For read-only physical-cleanup proof after the newly authorized synthetic recheck,
pass its **new Voice file ID** after the final `-` in the node invocation. Require
DELETED, non-null purgedAt, matching COMPLETED receipt/completedAt and blob ENOENT
from the shared private root. Any other stat error is not proof of absence. Do not
run a delete or retry against the historical failed fixture.

## 5. Migration and release comparison

Compare **every** successful ledger entry through M135 against this reviewed
checkout, not just the highest suffix or a row count. Produce local SHA-256 values:

```powershell
Get-ChildItem -LiteralPath .\prisma\migrations -Directory | Sort-Object Name | ForEach-Object {
  $sqlPath = Join-Path $_.FullName 'migration.sql'
  [pscustomobject]@{migration_name=$_.Name; checksum=(Get-FileHash -LiteralPath $sqlPath -Algorithm SHA256).Hash.ToLowerInvariant()}
}
```

All expected names/checksums must match, have finished_at, no active failure or
unresolved rollback, and include `202612070135_durable_voice_cleanup`. Investigate
duplicates/rolled-back attempts explicitly. Do not run migration deploy/status
as a substitute for exporting and comparing this read-only ledger. This work adds
no migration. Bind comparison to the exact served image/build record, including
any local correction later approved for release.

For power-loss causality obtain the actual incident UTC interval and existing
host/Docker/PostgreSQL evidence: abrupt shutdown/recovery, mount errors, corrupt or
missing exact fixture metadata/bytes, restart/OOM and ledger history. A newer
healthy probe, old orphan report or common storage subsystem establishes no causal
link. Do not reproduce power loss, alter controls or run a repair/restore.
