/**
 * Route patterns:
 *   /v1/users        exact
 *   /v1/users/*      exactly one segment
 *   /v1/**           any remaining path (including none)
 *   /v1/:id/orders   named single segment (same as *)
 */
export type CompiledPattern = { regex: RegExp; specificity: number };

const SEGMENT = /^[A-Za-z0-9._~%-]+$/;

export function compilePattern(pattern: string): CompiledPattern {
  if (!pattern.startsWith('/')) throw new Error('path pattern must start with "/"');
  const segments = pattern === '/' ? [] : pattern.slice(1).split('/');
  let re = '^';
  let specificity = 0;
  segments.forEach((seg, i) => {
    if (seg === '**') {
      if (i !== segments.length - 1) throw new Error('"**" is only allowed as the last segment');
      re += '(?:/.*)?';
      return;
    }
    if (seg === '*' || /^:[A-Za-z_][A-Za-z0-9_]*$/.test(seg)) {
      re += '/[^/]+';
      specificity += 1;
      return;
    }
    if (!SEGMENT.test(seg)) throw new Error(`invalid path segment "${seg}"`);
    re += '/' + seg.replace(/[.]/g, '\\.');
    specificity += 2;
  });
  if (segments.length === 0) re += '/?';
  re += '/?$';
  return { regex: new RegExp(re), specificity };
}

export function matchesPath(compiled: CompiledPattern, path: string): boolean {
  return compiled.regex.test(path);
}
