import Anthropic from '@anthropic-ai/sdk';
import { clusterPlan, diagramPlan, normaliseThemes, summaryPlan } from '@mirro/shared';
import type { AiProgress, BoardObject, EditPlan } from '@mirro/shared';
import { AI_USER_ID, SyncError, config, createBus, log, row, syncClient, tx } from '@mirro/server-kit';
import { basicEngine } from './basic.ts';
import { claudeEngine } from './claude.ts';
import { JobError } from './engine.ts';
import type { Engine, Issue } from './engine.ts';

interface Job { id: string; board_id: string; user_id: string; kind: 'cluster' | 'diagram' | 'summary' | 'critique'; input: any; attempts: number; progress: number }

const MAX_ATTEMPTS = 3, CONCURRENCY = 4;
/** A job whose worker died is picked up again when its lease runs out. Longer than the model timeout with one retry. */
const LEASE = '4 minutes';

export async function startWorker(options: { engine?: Engine } = {}) {
  const bus = await createBus();
  const claude = options.engine ?? (process.env.ANTHROPIC_API_KEY ? claudeEngine() : null);
  const running = new Set<Promise<void>>();
  let stopping = false;

  const claim = async (): Promise<Job | undefined> => (await row(
    `update ai_jobs set status = 'running', attempts = attempts + 1, run_after = now() + interval '${LEASE}'
     where id = (select id from ai_jobs where status in ('queued', 'running') and run_after <= now()
                 order by created_at for update skip locked limit 1)
     returning *`)) as Job | undefined;

  const report = async (job: Job, change: Record<string, unknown>) => {
    const keys = Object.keys(change);
    const saved = await row(
      `update ai_jobs set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1
       returning id, kind, status, stage, progress, error, engine, user_id as "userId"`, [job.id, ...Object.values(change)]);
    if (saved) await bus.publish(`board:${job.board_id}`, { event: { type: 'ai', job: saved as AiProgress } }).catch(() => {});
  };

  const pickEngine = async (): Promise<Engine> => {
    if (!claude) return basicEngine;
    const used = await row(`select count(*)::int as n from ai_jobs where created_at > now() - interval '1 day' and engine <> 'basic'`);
    return used!.n >= config.aiDailyLimit ? basicEngine : claude;
  };

  const saveCritique = (job: Job, issues: Issue[]) => tx(async (db) => {
    // Comments and completion commit together, so a retry cannot post them twice.
    const open = await row(`select 1 from ai_jobs where id = $1 and status = 'running' for update`, [job.id], db);
    if (!open) return;
    for (const i of issues) {
      await db.query('insert into comments (board_id, object_id, author_id, body) values ($1, $2, $3, $4)',
        [job.board_id, i.objectId, AI_USER_ID, `${{ high: 'High', medium: 'Medium', low: 'Low' }[i.severity]} priority. ${i.comment}`.slice(0, 4000)]);
    }
    await db.query(`update ai_jobs set status = 'done' where id = $1`, [job.id]);
  });

  const work = async (job: Job, engine: Engine) => {
    await report(job, { stage: 'Reading the board', progress: 10, engine: engine.name });
    const board = await syncClient.objects(job.board_id);
    const said = board.filter((o) => o.text.trim());
    const think = (stage: string) => report(job, { stage, progress: 35 });
    let label = '';
    let plan: (now: BoardObject[]) => EditPlan = () => ({});

    if (job.kind === 'cluster') {
      const wanted = new Set<string>(job.input.objectIds);
      const notes = board.filter((o) => wanted.has(o.id) && o.type === 'sticky');
      if (notes.length < 2) throw new JobError('Select at least two sticky notes to cluster.');
      const written = notes.filter((n) => n.text.trim());
      if (written.length < 2) throw new JobError('The selected notes are empty. Write something on them first.');
      await think(`Finding themes in ${written.length} notes`);
      const themes = normaliseThemes(await engine.cluster(written), notes.map((n) => n.id));
      label = `Clustered ${notes.length} notes into ${themes.length} themes`;
      plan = (now) => clusterPlan(now, themes);
    } else if (job.kind === 'diagram') {
      await think('Designing the diagram');
      const d = await engine.diagram(job.input.prompt);
      if (!d.nodes.length) throw new JobError('Nothing to draw came back. Describe the parts you want to see.');
      label = `Drew "${d.title}"`;
      plan = (now) => diagramPlan(now, d, job.input.near);
    } else if (job.kind === 'summary') {
      if (!said.length) throw new JobError('The board has no text to summarise yet.');
      await think('Summarising the board');
      const s = await engine.summary(board);
      label = `Summarised the board, ${s.actions.length} action items`;
      plan = (now) => summaryPlan(now, s, job.input.near);
    } else {
      if (!said.length) throw new JobError('The board has no design to review yet.');
      await think('Reviewing the design');
      const issues = await engine.critique(board);
      await saveCritique(job, issues);
      await bus.publish(`board:${job.board_id}`, { event: { type: 'comments' } }).catch(() => {});
      await report(job, { status: 'done', stage: issues.length ? `Left ${issues.length} comments` : 'Found nothing to comment on', progress: 100, finished_at: new Date() });
      return;
    }

    await report(job, { stage: 'Placing the result', progress: 80 });
    // People kept working while the model was thinking: lay out against the board as it is now.
    const edit = plan(await syncClient.objects(job.board_id));
    if (!edit.create?.length) throw new JobError('The notes were deleted before the result was ready.');
    await syncClient.edit(job.board_id, { id: job.id, kind: job.kind, label, userId: job.user_id }, edit);
    await report(job, { status: 'done', stage: label, progress: 100, finished_at: new Date() });
  };

  const run = async (job: Job) => {
    const fail = (error: string) => report(job, { status: 'failed', stage: 'Failed', error, finished_at: new Date() });
    try {
      if (job.attempts > MAX_ATTEMPTS) return await fail('This kept failing. Try again in a few minutes.');
      const engine = await pickEngine();
      try {
        await work(job, engine);
      } catch (error) {
        // The model being unavailable should not leave people with nothing.
        const modelFault = engine !== basicEngine && !(error instanceof JobError) && !(error instanceof SyncError);
        if (!modelFault) throw error;
        const permanent = error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError || error instanceof Anthropic.BadRequestError;
        log('worker', 'model failed', { job: job.id, attempt: job.attempts, error: String(error) });
        if (!permanent && job.attempts < 2) throw error;
        await work(job, basicEngine);
      }
    } catch (error) {
      if (error instanceof JobError) return await fail(error.message);
      if (error instanceof SyncError && error.status === 404) return await fail('The board was deleted.');
      log('worker', 'job failed', { job: job.id, attempt: job.attempts, error: String(error) });
      if (job.attempts >= MAX_ATTEMPTS) return await fail('Something went wrong while working on this. Try again.');
      await report(job, { status: 'queued', stage: 'Retrying', progress: 0, run_after: new Date(Date.now() + 1500 * 2 ** job.attempts) });
    }
  };

  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (!stopping && running.size < CONCURRENCY) {
        const job = await claim();
        if (!job) break;
        const p: Promise<void> = run(job).catch((e) => log('worker', 'could not record a result', { job: job.id, error: String(e) }))
          .finally(() => { running.delete(p); void pump(); });
        running.add(p);
      }
    } catch (error) {
      log('worker', 'claim failed', { error: String(error) });
    } finally {
      pumping = false;
    }
  };
  // The bus wakes the worker at once; the timer covers missed messages, retries and expired leases.
  // Not on Vercel: a copy may be frozen at any moment, so it takes jobs only inside drain(), which keeps it awake.
  let timer: NodeJS.Timeout | undefined;
  if (!config.serverless) {
    await bus.subscribe('ai-jobs', () => void pump());
    timer = setInterval(() => void pump(), 2000);
    void pump();
  }
  log('worker', 'ready', { engine: claude?.name ?? 'basic' });

  return {
    /** Takes jobs until none is waiting, here or for a retry. */
    async drain() {
      while (!stopping) {
        await pump();
        if (running.size) await Promise.race(running);
        else if (await row(`select 1 from ai_jobs where status = 'queued' and run_after < now() + interval '20 seconds' limit 1`)) await new Promise((r) => setTimeout(r, 1000));
        else return;
      }
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      await Promise.race([Promise.all(running), new Promise((r) => setTimeout(r, 8000))]);
      await bus.close();
    },
  };
}

if (import.meta.main) {
  const worker = await startWorker();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void worker.stop().finally(() => process.exit(0)));
}
