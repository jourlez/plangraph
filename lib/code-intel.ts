// Which Claude Code code intelligence plugin and language server binary a repository's languages need (https://code.claude.com/docs/en/plugins/code-intelligence,
// read 2026-12-16). Pure data and one function: no process, no file. `setup doctor` uses it to say what is missing; plangraph never installs or runs a server.
export interface LangServer { readonly language: string; readonly exts: readonly string[]; readonly plugin: string; readonly binary: string }

export const LANG_SERVERS: readonly LangServer[] = Object.freeze([
  { language: 'C/C++', exts: ['c', 'cc', 'cpp', 'cxx', 'h', 'hpp'], plugin: 'clangd-lsp', binary: 'clangd' },
  { language: 'C#', exts: ['cs'], plugin: 'csharp-lsp', binary: 'csharp-ls' },
  { language: 'Go', exts: ['go'], plugin: 'gopls-lsp', binary: 'gopls' },
  { language: 'Java', exts: ['java'], plugin: 'jdtls-lsp', binary: 'jdtls' },
  { language: 'Kotlin', exts: ['kt', 'kts'], plugin: 'kotlin-lsp', binary: 'kotlin-lsp' },
  { language: 'Lua', exts: ['lua'], plugin: 'lua-lsp', binary: 'lua-language-server' },
  { language: 'PHP', exts: ['php'], plugin: 'php-lsp', binary: 'intelephense' },
  { language: 'Python', exts: ['py'], plugin: 'pyright-lsp', binary: 'pyright-langserver' },
  { language: 'Ruby', exts: ['rb'], plugin: 'ruby-lsp', binary: 'ruby-lsp' },
  { language: 'Rust', exts: ['rs'], plugin: 'rust-analyzer-lsp', binary: 'rust-analyzer' },
  { language: 'Swift', exts: ['swift'], plugin: 'swift-lsp', binary: 'sourcekit-lsp' },
  { language: 'TypeScript and JavaScript', exts: ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'], plugin: 'typescript-lsp', binary: 'typescript-language-server' },
]);

export interface LangNeed { readonly server: LangServer; /** files of the language across the given repositories */ readonly files: number }

/** The language servers the file counts by extension call for, most files first. `perRepo` is the `languages` map of each repo row (extension to file count). A language under `minFiles` files is left out (a stray script). */
export function langNeeds(perRepo: readonly Record<string, number>[], minFiles = 5): LangNeed[] {
  const total = new Map<string, number>();
  for (const repo of perRepo) for (const [ext, n] of Object.entries(repo)) if (Number.isFinite(n)) total.set(ext.replace(/^\./, '').toLowerCase(), (total.get(ext.replace(/^\./, '').toLowerCase()) ?? 0) + n);
  return LANG_SERVERS.map((server) => ({ server, files: server.exts.reduce((a, e) => a + (total.get(e) ?? 0), 0) })).filter((x) => x.files >= minFiles).sort((a, b) => b.files - a.files || (a.server.language < b.server.language ? -1 : 1));
}
