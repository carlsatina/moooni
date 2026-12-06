import type { ExceptionData, StackFrame } from '@moooni/telemetry-schema';

/**
 * OpenTelemetry carries a stack trace as one string (`exception.stacktrace`), in the runtime's own format. This turns
 * the common formats into Moooni frames (oldest call first, the throwing frame last) so OTLP errors are grouped by
 * stack trace like SDK errors (ADR 0041): .NET, Java and other JVM languages, Python, Go, JavaScript (V8), Ruby, PHP.
 * Unrecognized text gives no frames (the error is then grouped by type and message). Chained exceptions (.NET inner
 * exceptions, Java "Caused by", Python's chained tracebacks) become further exceptions, outermost first.
 */

const MAX_FRAMES = 250;
const MAX_EXCEPTIONS = 5;
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

export interface Section {
  type?: string;
  value?: string;
  /** Oldest call first. */
  frames: StackFrame[];
}

function frame(f: { filename?: string; module?: string; function?: string; lineno?: number; colno?: number; context_line?: string; in_app: boolean }): StackFrame {
  const out: StackFrame = { in_app: f.in_app };
  if (f.filename) out.filename = cut(f.filename, 1024);
  if (f.module) out.module = cut(f.module, 512);
  if (f.function) out.function = cut(f.function, 512);
  if (f.lineno !== undefined && Number.isSafeInteger(f.lineno) && f.lineno >= 0) out.lineno = f.lineno;
  if (f.colno !== undefined && Number.isSafeInteger(f.colno) && f.colno >= 0) out.colno = f.colno;
  if (f.context_line) out.context_line = cut(f.context_line, 1024);
  return out;
}

/** "Type: message" header line (Java, .NET, Python, JavaScript). */
function header(line: string): { type: string; value?: string } | undefined {
  const m = /^\s*([\w$.`<>[\]+/-]+?)(?::\s?(.*))?$/.exec(line.trim());
  if (!m || !/[A-Za-z]/.test(m[1]!)) return undefined;
  return { type: m[1]!, value: m[2] || undefined };
}

// ---------------- .NET ----------------

const DOTNET_FRAME = /^\s*at (.+?)\((.*?)\)(?: in (.+?):line (\d+))?\s*$/;
const DOTNET_LIBS = /^(System|Microsoft|Npgsql|Newtonsoft|StackExchange|Grpc|Polly|Serilog|MediatR|AutoMapper|FluentValidation|Dapper|Swashbuckle|Hangfire|Castle|MySqlConnector|Pomelo|Azure|Amazon|Google|Humanizer|Quartz|MassTransit|RabbitMQ|Confluent|OpenTelemetry)\b/;

/**
 * Compiler-generated names → the method the developer wrote: async state machines (`<CreateAsync>d__4.MoveNext`, and
 * `<…>d.MoveNext` in release builds), lambdas (`<>c.<Create>b__0_1`, `<>c.<<Main>$>b__0_5` in top-level programs),
 * local functions (`<Invoke>g__Awaited|10_0`) and closure classes (`<>c__DisplayClass3_0`).
 */
export function dotnetName(path: string): { module: string; function: string } {
  let mod: string;
  let fn: string;
  const sm = /^(.*)\.<(.+)>d(?:__\d+)?\.MoveNext$/.exec(path);
  if (sm) {
    mod = sm[1]!;
    fn = sm[2]!;
  } else {
    // The method is after the last "." outside angle brackets.
    let depth = 0;
    let dot = -1;
    for (let i = 0; i < path.length; i++) {
      const c = path[i];
      if (c === '<') depth++;
      else if (c === '>') depth = Math.max(0, depth - 1);
      else if (c === '.' && depth === 0) dot = i;
    }
    mod = dot > 0 ? path.slice(0, dot) : '';
    fn = dot > 0 ? path.slice(dot + 1) : path;
  }
  const plain = (x: string) => x.replace(/^<(.+)>\$$/, '$1'); // <Main>$ → Main
  const lambda = /^<(.*)>b__[\w]+$/.exec(fn);
  const local = /^<(.*)>g__(\w+)\|[\w]+$/.exec(fn);
  if (lambda) fn = `${plain(lambda[1]!) || 'lambda'} (lambda)`;
  else if (local) fn = local[2]!;
  else fn = plain(fn);
  mod = mod.replace(/\.<>c(?:__DisplayClass[\w]+)?$/, '').replace(/\.<>c(?:__DisplayClass[\w]+)?\./g, '.');
  return { module: mod, function: fn };
}

function dotnetFrame(line: string): StackFrame | undefined {
  const m = DOTNET_FRAME.exec(line);
  if (!m) return undefined;
  const { module: mod, function: fn } = dotnetName(m[1]!.trim().replace(/\[[^\]]*\]/g, '').replace(/`\d+/g, ''));
  // Frames without a type (runtime-generated lambda_method…, dynamic methods) are not the application's code.
  return frame({ module: mod || undefined, function: fn, filename: m[3], lineno: m[4] ? Number(m[4]) : undefined, in_app: !!mod && !DOTNET_LIBS.test(mod) });
}

/** "Npgsql.PostgresException (0x80004005): 23505: …": the HRESULT is not part of the type. */
const dotnetHeader = (s: string) => header(s.replace(/^(\s*[\w.`+<>[\]]+) \(0x[0-9A-Fa-f]+\)/, '$1'));

function parseDotnet(lines: string[]): Section[] {
  // ToString(): "Outer: msg\n ---> Inner: msg\n   at inner frames\n   --- End of inner exception stack trace ---\n   at outer frames".
  // Each "--->" opens a deeper inner exception; each "End of inner exception" returns to the one around it.
  const headers: { type?: string; value?: string }[] = [];
  const frames: StackFrame[][] = [];
  let depth = 0;
  const first = lines.find((l) => l.trim());
  if (first && !DOTNET_FRAME.test(first)) headers[0] = dotnetHeader(first.split(' ---> ')[0]!) ?? {};
  for (const line of lines) {
    const inner = line.split(' ---> ');
    for (let i = 1; i < inner.length; i++) {
      depth++;
      headers[depth] = dotnetHeader(inner[i]!) ?? {};
    }
    if (/^\s*--- End of inner exception stack trace ---/.test(line)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const f = dotnetFrame(line);
    if (f) (frames[depth] ??= []).push(f);
  }
  const n = Math.max(headers.length, frames.length, 1);
  return Array.from({ length: n }, (_, i) => ({ ...headers[i], frames: (frames[i] ?? []).reverse() }));
}

// ---------------- Java / JVM ----------------

const JAVA_FRAME = /^\s*at (?:[\w.$@-]*\/)*([\w$.<>-]+)\.([\w$<>-]+)\(([^)]*)\)\s*$/;
const JAVA_LIBS = /^(java|javax|jdk|sun|com\.sun|kotlin|kotlinx|scala|org\.springframework|org\.apache|io\.netty|reactor|org\.hibernate|com\.fasterxml|ch\.qos|org\.eclipse|io\.undertow|org\.junit|jakarta|io\.micrometer|io\.opentelemetry|com\.zaxxer|org\.postgresql|io\.grpc|okhttp3|com\.google|io\.vertx|io\.quarkus|io\.micronaut|akka|play)\./;

function parseJava(lines: string[]): Section[] {
  const sections: Section[] = [];
  let cur: Section | undefined;
  for (const line of lines) {
    const m = JAVA_FRAME.exec(line);
    if (m) {
      cur ??= { frames: [] };
      const src = /^([^:]+?)(?::(\d+))?$/.exec(m[3]!);
      const file = src && src[1] !== 'Native Method' && src[1] !== 'Unknown Source' ? src[1] : undefined;
      cur.frames.push(frame({ module: m[1], function: m[2], filename: file, lineno: src?.[2] ? Number(src[2]) : undefined, in_app: !JAVA_LIBS.test(`${m[1]}.`) }));
      continue;
    }
    if (/^\s*\.\.\. \d+ (more|common frames omitted)/.test(line) || !line.trim()) continue;
    const caused = /^\s*Caused by: (.*)$/.exec(line);
    if (caused || !cur) {
      cur = { ...header(caused ? caused[1]! : line), frames: [] };
      sections.push(cur);
    }
  }
  if (!sections.length && cur) sections.push(cur);
  for (const s of sections) s.frames.reverse();
  return sections;
}

// ---------------- Python ----------------

const PY_FRAME = /^\s*File "(.+?)", line (\d+)(?:, in (.+))?$/;
const PY_CHAIN = /^(The above exception was the direct cause of the following exception:|During handling of the above exception, another exception occurred:)$/;
const PY_LIBS = /[\\/](site-packages|dist-packages)[\\/]|[\\/]lib[\\/]python\d+(\.\d+)?[\\/]|^<frozen /;

function parsePython(lines: string[]): Section[] {
  // Oldest traceback first; the exception being reported is the last one.
  const sections: Section[] = [];
  let cur: Section = { frames: [] };
  let last: StackFrame | undefined;
  for (const line of lines) {
    if (PY_CHAIN.test(line.trim())) {
      sections.push(cur);
      cur = { frames: [] };
      last = undefined;
      continue;
    }
    const m = PY_FRAME.exec(line);
    if (m) {
      last = frame({ filename: m[1], lineno: Number(m[2]), function: m[3], in_app: !PY_LIBS.test(m[1]!) });
      cur.frames.push(last);
      continue;
    }
    if (/^Traceback \(most recent call last\):/.test(line) || !line.trim()) continue;
    if (/^\s{4,}\S/.test(line) && last && !last.context_line) {
      last.context_line = cut(line.trim(), 1024);
      continue;
    }
    if (/^\s*[\^~\s]+$/.test(line)) continue; // caret markers (Python 3.11+)
    if (/^\S/.test(line)) Object.assign(cur, header(line));
  }
  sections.push(cur);
  return sections.reverse();
}

// ---------------- Go ----------------

function parseGo(lines: string[]): Section[] {
  const frames: StackFrame[] = [];
  for (let i = 0; i < lines.length; i++) {
    const loc = /^\s+(\S+\.go):(\d+)(?: \+0x[0-9a-f]+)?\s*$/.exec(lines[i]!);
    if (!loc) continue;
    const fnLine = (lines[i - 1] ?? '').trim();
    const fn = fnLine.replace(/\([^()]*\)$/, '').replace(/^created by /, '').replace(/ in goroutine \d+$/, '');
    const file = loc[1]!;
    const lib = /\/pkg\/mod\/|\/go\/src\/|^\/usr\/local\/go\/|^\$GOROOT/.test(file) || /^(runtime|net\/http|net|reflect|syscall|internal\/)/.test(fn);
    frames.push(frame({ function: fn || undefined, filename: file, lineno: Number(loc[2]), in_app: !lib }));
  }
  return [{ frames: frames.reverse() }];
}

// ---------------- JavaScript (V8) ----------------

const JS_FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;

function parseJs(lines: string[]): Section[] {
  const s: Section = { frames: [] };
  for (const line of lines) {
    const m = JS_FRAME.exec(line);
    if (!m) {
      if (!s.frames.length && !s.type && line.trim()) Object.assign(s, header(line));
      continue;
    }
    const file = m[2]!.replace(/^file:\/\//, '');
    s.frames.push(frame({ function: m[1], filename: file, lineno: Number(m[3]), colno: Number(m[4]), in_app: !/node_modules|^node:|^internal\//.test(file) }));
  }
  s.frames.reverse();
  return [s];
}

// ---------------- Ruby ----------------

const RUBY_FRAME = /^\s*(?:from )?(.+?):(\d+):in [`'](.+)'\s*$/;

function parseRuby(lines: string[]): Section[] {
  const frames: StackFrame[] = [];
  for (const line of lines) {
    const m = RUBY_FRAME.exec(line);
    if (m) frames.push(frame({ filename: m[1], lineno: Number(m[2]), function: m[3], in_app: !/\/gems\/|\/ruby\/\d|^<internal:/.test(m[1]!) }));
  }
  return [{ frames: frames.reverse() }];
}

// ---------------- PHP ----------------

const PHP_FRAME = /^#\d+ (.+?)\((\d+)\): (.+?)(?:\(.*\))?\s*$/;

function parsePhp(lines: string[]): Section[] {
  const frames: StackFrame[] = [];
  for (const line of lines) {
    const m = PHP_FRAME.exec(line.trim());
    if (m) frames.push(frame({ filename: m[1], lineno: Number(m[2]), function: m[3], in_app: !/\/vendor\//.test(m[1]!) }));
  }
  return [{ frames: frames.reverse() }];
}

// ---------------- entry point ----------------

function parseSections(text: string): Section[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const any = (re: RegExp) => lines.some((l) => re.test(l));
  if (any(/^Traceback \(most recent call last\):/) || any(PY_FRAME)) return parsePython(lines);
  if (any(/^\s*at [\w.$@/-]+\((?:[\w$-]+\.(?:java|kt|kts|scala|groovy|clj)(?::\d+)?|Native Method|Unknown Source)\)\s*$/)) return parseJava(lines);
  if (any(/^\s+\S+\.go:\d+(?: \+0x[0-9a-f]+)?\s*$/)) return parseGo(lines);
  if (any(RUBY_FRAME)) return parseRuby(lines);
  if (any(/^#\d+ .+?\(\d+\): /)) return parsePhp(lines);
  if (any(JS_FRAME)) return parseJs(lines);
  if (any(DOTNET_FRAME)) return parseDotnet(lines);
  return [];
}

/**
 * Moooni exceptions (outermost first) for an OTel exception: `exception.type`, `exception.message` and
 * `exception.stacktrace`. The attributes win over what the text says for the outermost exception.
 */
export function toExceptions(type: string | undefined, message: string | undefined, stacktrace: string | undefined): ExceptionData[] {
  let sections: Section[];
  try {
    sections = stacktrace ? parseSections(stacktrace.slice(0, 200_000)) : [];
  } catch {
    sections = []; // a parser bug must never lose the error itself
  }
  const first = sections[0];
  // Some exporters give the short type name (.NET logs: "InvalidOperationException") where the text and other signals
  // have the full one ("System.InvalidOperationException"): use the full name, so both group into one issue.
  const full = first?.type && type && first.type !== type && /[.+$]/.test(first.type) && first.type.endsWith(`.${type}`) ? first.type : undefined;
  const outer: Section = { type: full || type || first?.type || 'Error', value: message ?? first?.value, frames: first?.frames ?? [] };
  return [outer, ...sections.slice(1)].slice(0, MAX_EXCEPTIONS).map((s) => {
    const e: ExceptionData = { type: cut(s.type || 'Error', 256) };
    if (s.value) e.value = cut(s.value, 8192);
    if (s.frames.length) e.stacktrace = { frames: s.frames.slice(-MAX_FRAMES) };
    return e;
  });
}
