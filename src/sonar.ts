import { lstat } from 'node:fs/promises';
import path from 'node:path';

export type Finding = {
  key: string;
  rule: string;
  message: string;
  path: string;
  line?: number;
};

const PAGE_SIZE = 100;
const MAX_ISSUES = 10_000;

type Issue = { key: string; rule: string; message: string; component: string; line?: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseIssue(value: unknown): Issue {
  if (!isRecord(value) || typeof value.key !== 'string' || !value.key ||
      typeof value.rule !== 'string' || !value.rule || typeof value.message !== 'string' ||
      typeof value.component !== 'string' || !value.component ||
      (value.line !== undefined && (!Number.isSafeInteger(value.line) || (value.line as number) < 1))) {
    throw new Error('Malformed SonarQube issue');
  }
  return value as Issue;
}

async function safeFile(root: string, relative: string): Promise<boolean> {
  // Sonar component paths are slash-separated, independent of the host OS.
  if (!relative || relative.includes('\\') || relative.includes(':') ||
      relative.startsWith('/') || !/\.(?:js|jsx|ts|tsx)$/.test(relative)) return false;
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\0'))) return false;
  let current = root;
  try {
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) return false;
    }
    return true;
  } catch (error) {
    if (isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP')) return false;
    throw error;
  }
}

type SonarConnection = { url: string; token: string; project: string };

function sonarRequest(token: string): RequestInit {
  return {
    headers: token ? { Authorization: `Basic ${Buffer.from(`${token}:`).toString('base64')}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  };
}

export async function latestAnalysis(options: SonarConnection): Promise<{ id: string; revision: string } | undefined> {
  const url = new URL('/api/project_analyses/search', options.url);
  url.searchParams.set('project', options.project);
  url.searchParams.set('ps', '1');
  const response = await fetch(url, sonarRequest(options.token));
  if (!response.ok) return undefined;
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.analyses)) return undefined;
  const analysis: unknown = body.analyses[0];
  return isRecord(analysis) && typeof analysis.key === 'string' && analysis.key.trim() !== '' && typeof analysis.revision === 'string'
    ? { id: analysis.key, revision: analysis.revision }
    : undefined;
}

export async function qualityGate(options: SonarConnection & { analysisId?: string }): Promise<string | undefined> {
  const url = new URL('/api/qualitygates/project_status', options.url);
  if (options.analysisId) url.searchParams.set('analysisId', options.analysisId);
  else url.searchParams.set('projectKey', options.project);
  const response = await fetch(url, sonarRequest(options.token));
  if (!response.ok) return undefined;
  const body: unknown = await response.json();
  if (!isRecord(body) || !isRecord(body.projectStatus)) return undefined;
  const status = body.projectStatus.status;
  return typeof status === 'string' && ['OK', 'WARN', 'ERROR', 'NONE'].includes(status) ? status : undefined;
}

/** Read a decision for a specific committed candidate, never the project's generic gate. */
export async function checkCandidateGate(options: SonarConnection, revision: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision)) throw new Error('Provide the full Git commit SHA');
  const expected = revision.toLowerCase();
  const analysis = await latestAnalysis(options);
  if (!analysis) return { revision: expected, decision: 'unavailable' };
  if (analysis.revision.toLowerCase() !== expected) return { revision: expected, analyzedRevision: analysis.revision, decision: 'revision_mismatch' };
  const gate = await qualityGate({ ...options, analysisId: analysis.id });
  return { revision: expected, analysisId: analysis.id, gate: gate ?? null,
    decision: gate === 'OK' ? 'passed' : gate === 'ERROR' || gate === 'WARN' ? 'blocked' : 'unavailable' };
}

export async function scanSonar(options: SonarConnection & { root: string; sourcePrefix?: string }): Promise<Finding[]> {
  const root = path.resolve(options.root);
  const prefixParts = options.sourcePrefix?.split('/') ?? [];
  if (prefixParts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) {
    throw new Error('SonarQube source prefix must be a repository-relative directory using forward slashes');
  }
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('SonarQube root must be a non-symlink directory');
  const findings: Finding[] = [];
  let expectedTotal: number | undefined;
  let received = 0;
  for (let page = 1; ; page++) {
    const url = new URL('/api/issues/search', options.url);
    url.searchParams.set('projectKeys', options.project);
    url.searchParams.set('types', 'CODE_SMELL');
    url.searchParams.set('resolved', 'false');
    url.searchParams.set('p', String(page));
    url.searchParams.set('ps', String(PAGE_SIZE));
    const response = await fetch(url, sonarRequest(options.token));
    if (!response.ok) throw new Error(`SonarQube request failed with HTTP ${response.status}`);
    let body: unknown;
    try { body = await response.json(); } catch { throw new Error('Malformed SonarQube response'); }
    if (!isRecord(body) || !Array.isArray(body.issues) || !isRecord(body.paging)) throw new Error('Malformed SonarQube response');
    const { pageIndex, pageSize, total } = body.paging;
    if (pageIndex !== page || pageSize !== PAGE_SIZE || !Number.isSafeInteger(total) ||
        (total as number) < 0 || (total as number) > MAX_ISSUES ||
        (expectedTotal !== undefined && total !== expectedTotal) ||
        body.issues.length !== Math.min(PAGE_SIZE, (total as number) - received)) {
      throw new Error('Malformed or oversized SonarQube response');
    }
    expectedTotal = total as number;
    for (const raw of body.issues) {
      const issue = parseIssue(raw);
      const prefix = `${options.project}:`;
      if (!issue.component.startsWith(prefix)) continue;
      const relative = [...prefixParts, issue.component.slice(prefix.length)].join('/');
      if (!await safeFile(root, relative)) continue;
      const finding: Finding = { key: issue.key, rule: issue.rule, message: issue.message, path: relative };
      if (issue.line !== undefined) finding.line = issue.line;
      findings.push(finding);
    }
    received += body.issues.length;
    if (received === expectedTotal) return findings;
  }
}
