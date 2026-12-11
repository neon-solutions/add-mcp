const TEMPLATE_PATTERN = /\$\{([^}]+)\}/g;

export function findTemplateVars(value: string): string[] {
  const vars: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_PATTERN.exec(value)) !== null) {
    vars.push(match[1]!);
  }
  TEMPLATE_PATTERN.lastIndex = 0;
  return vars;
}

/** Replace each `${VAR}` with the same placeholder (non-interactive / -y installs). */
export function substituteTemplatePlaceholders(
  value: string,
  replacement: string,
): string {
  return value.replace(/\$\{([^}]+)\}/g, () => replacement);
}

type AskTemplateVar = (varName: string) => Promise<string | symbol>;

export async function resolveTemplates(
  value: string,
  ask: AskTemplateVar,
): Promise<{ resolved: string; cancelled: boolean }> {
  const vars = new Set(findTemplateVars(value));
  if (vars.size === 0) return { resolved: value, cancelled: false };

  const answers = new Map<string, string>();
  for (const varName of vars) {
    const answer = await ask(varName);
    if (typeof answer === "symbol") return { resolved: value, cancelled: true };
    answers.set(varName, typeof answer === "string" ? answer : "");
  }
  // A replacer function inserts answers literally (no `$&`-style patterns),
  // and one pass over the original never re-scans an inserted answer.
  const resolved = value.replace(
    TEMPLATE_PATTERN,
    (match, varName: string) => answers.get(varName) ?? match,
  );
  return { resolved, cancelled: false };
}

/** Ask once per variable name across all values of one record or array. */
function askOncePerVar(ask: AskTemplateVar): AskTemplateVar {
  const answers = new Map<string, Promise<string | symbol>>();
  return (varName) => {
    let answer = answers.get(varName);
    if (!answer) {
      answer = ask(varName);
      answers.set(varName, answer);
    }
    return answer;
  };
}

export async function resolveRecordTemplates(
  record: Record<string, string>,
  ask: AskTemplateVar,
): Promise<{ resolved: Record<string, string>; cancelled: boolean }> {
  const askOnce = askOncePerVar(ask);
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    const result = await resolveTemplates(value, askOnce);
    if (result.cancelled) return { resolved: record, cancelled: true };
    resolved[key] = result.resolved;
  }
  return { resolved, cancelled: false };
}

export async function resolveArrayTemplates(
  values: string[],
  ask: AskTemplateVar,
): Promise<{ resolved: string[]; cancelled: boolean }> {
  const askOnce = askOncePerVar(ask);
  const resolved: string[] = [];
  for (const value of values) {
    const result = await resolveTemplates(value, askOnce);
    if (result.cancelled) return { resolved: values, cancelled: true };
    resolved.push(result.resolved);
  }
  return { resolved, cancelled: false };
}

export function hasTemplateVars(
  values: Record<string, string> | string[],
): boolean {
  const strings = Array.isArray(values) ? values : Object.values(values);
  return strings.some((v) => findTemplateVars(v).length > 0);
}
