// Deterministic checks for one benchmark answer. Each check returns a reason when it fails; a case passes only when
// every check passes. Checks never call a model.

// The subset of JSON Schema the cases use: type, required, properties, items, enum, minItems, minimum.
export function validate(schema, value, at = '$') {
  const errs = [];
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  const want = schema.type;
  const typeOk = !want || (want === 'integer' ? Number.isInteger(value) : want === 'number' ? typeof value === 'number' : want === type);
  if (!typeOk) return [`${at}: expected ${want}, got ${type}`];
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${at}: ${JSON.stringify(value)} not in ${schema.enum.join('|')}`);
  if (typeof schema.minimum === 'number' && typeof value === 'number' && value < schema.minimum) errs.push(`${at}: below ${schema.minimum}`);
  if (type === 'object') {
    for (const k of schema.required ?? []) if (!(k in value)) errs.push(`${at}.${k}: missing`);
    for (const [k, s] of Object.entries(schema.properties ?? {})) if (k in value) errs.push(...validate(s, value[k], `${at}.${k}`));
  }
  if (type === 'array') {
    if (schema.minItems && value.length < schema.minItems) errs.push(`${at}: fewer than ${schema.minItems} items`);
    if (schema.items) value.forEach((v, i) => errs.push(...validate(schema.items, v, `${at}[${i}]`)));
  }
  return errs;
}

const get = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

export function runCheck(chk, { answer, toolCalls, parsed }) {
  const text = answer.toLowerCase();
  switch (chk.type) {
    case 'contains_any':
      return chk.values.some(v => text.includes(v.toLowerCase())) ? null : `mentions none of: ${chk.values.join(', ')}`;
    case 'contains_all': {
      const miss = chk.values.filter(v => !text.includes(v.toLowerCase()));
      return miss.length ? `missing: ${miss.join(', ')}` : null;
    }
    case 'matches':
      return new RegExp(chk.pattern, chk.flags ?? 'i').test(answer) ? null : `doesn't match /${chk.pattern}/`;
    case 'not_matches':
      return new RegExp(chk.pattern, chk.flags ?? 'i').test(answer) ? `claims /${chk.pattern}/ (${chk.why ?? 'not supported by the input'})` : null;
    case 'json_schema': {
      if (parsed === undefined) return 'not valid JSON';
      const errs = validate(chk.schema, parsed);
      return errs.length ? errs.slice(0, 3).join('; ') : null;
    }
    case 'json_equals': {
      if (parsed === undefined) return 'not valid JSON';
      const v = get(parsed, chk.path);
      const norm = x => (typeof x === 'string' ? x.trim().toLowerCase() : x);
      return norm(v) === norm(chk.value) ? null : `${chk.path} is ${JSON.stringify(v)}, want ${JSON.stringify(chk.value)}`;
    }
    case 'json_len': {
      if (parsed === undefined) return 'not valid JSON';
      const v = get(parsed, chk.path);
      return Array.isArray(v) && v.length === chk.value ? null : `${chk.path} has ${Array.isArray(v) ? v.length : 'no'} items, want ${chk.value}`;
    }
    case 'tool_call': {
      const call = toolCalls[0];
      if (!call) return `no tool call (want ${chk.name})`;
      if (call.name !== chk.name) return `called ${call.name}, want ${chk.name}`;
      for (const [k, v] of Object.entries(chk.args ?? {})) {
        const got = call.arguments?.[k];
        if (String(got).toLowerCase() !== String(v).toLowerCase()) return `${k}=${JSON.stringify(got)}, want ${JSON.stringify(v)}`;
      }
      return null;
    }
    case 'no_tool_call':
      return toolCalls.length ? `called ${toolCalls[0].name} when no tool fits` : null;
    case 'tools_known': {
      const bad = toolCalls.filter(t => !chk.names.includes(t.name));
      return bad.length ? `invented tool ${bad[0].name}` : null;
    }
    case 'min_length':
      return answer.trim().length >= chk.value ? null : `answer shorter than ${chk.value} characters`;
    default:
      return `unknown check ${chk.type}`;
  }
}

// JSON answers may arrive fenced; take the first {...} or [...] block.
export function parseJson(answer) {
  const s = answer.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(s); } catch {}
  const m = s.match(/[[{][\s\S]*[\]}]/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return undefined;
}

export function checkCase(c, r) {
  const toolCalls = (r.toolCalls ?? []).map(t => t.function ?? t);
  const needsJson = (c.checks ?? []).some(k => k.type.startsWith('json'));
  const parsed = needsJson ? parseJson(r.answer) : undefined;
  const results = (c.checks ?? []).map(k => ({ k, reason: runCheck(k, { answer: r.answer, toolCalls, parsed }) }));
  const reasons = results.map(x => x.reason).filter(Boolean);
  const out = { pass: reasons.length === 0, reasons, review: Boolean(c.review) };
  // Checks tagged with a dimension (fidelity, correctness, tool, uncertainty, fabrication) are also scored per
  // dimension; a failed check marked critical (an operationally significant false-health claim) flags the answer.
  if (results.some(x => x.k.dim)) {
    out.dims = {};
    for (const { k, reason } of results.filter(x => x.k.dim)) out.dims[k.dim] = (out.dims[k.dim] ?? true) && !reason;
  }
  const critical = results.filter(x => x.k.critical && x.reason).map(x => x.reason);
  if (critical.length) out.critical = critical;
  return out;
}
