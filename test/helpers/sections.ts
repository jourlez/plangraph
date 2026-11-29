// `plangraph ticket KEY` answers in sections (`== ticket`, `== ready`, `== links`, `== chain`, `== context`): the text of one section.
export const section = (out: string, name: string): string => {
  const lines = out.split('\n'), i = lines.indexOf(`== ${name}`);
  if (i < 0) return '';
  const j = lines.findIndex((l, k) => k > i && l.startsWith('== '));
  return lines.slice(i + 1, j < 0 ? lines.length : j).join('\n').replace(/\n+$/, '') + '\n';
};
