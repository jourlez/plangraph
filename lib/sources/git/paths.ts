// Path rules shared by the git and docs sources: which files are never read, which are only named, how a path becomes a language.
// Pure. Everything the sources read is chosen by an allowlist; these rules are a second wall so a secret file is never read even by mistake.

const VENDORED = new Set(['node_modules', 'bin', 'obj', 'dist', 'vendor', 'third_party', 'bower_components', '.venv', 'venv', '__pycache__', 'target', '.next', '.nuxt', 'coverage', '.vs', '.git', '.gradle']);
const SECRET_NAME = /^(\.env(\..*)?|.*\.(pfx|p12|pem|key|jks|keystore|ppk|kdbx|publishsettings)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|secrets?\.(json|ya?ml)|credentials(\.json)?)$/i;
const SETTINGS_NAME = /^(appsettings|local\.settings|launchSettings|web)(\.[A-Za-z0-9_-]+)*\.(json|config)$/i;

export const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
/** True when any directory of the path is a build output, dependency or tool folder. */
export const isVendored = (p: string): boolean => p.split('/').slice(0, -1).some((s) => VENDORED.has(s));
/** True for a file whose content must never be read (a credential container). */
export const isSecretFile = (p: string): boolean => SECRET_NAME.test(baseName(p));
/** True for a configuration file that holds values: its path is recorded, its content never read (appsettings*.json, local.settings.json, web.config). */
export const isSettingsFile = (p: string): boolean => SETTINGS_NAME.test(baseName(p)) && !isVendored(p);
/** The extension of a file, lower case, without the dot; '' when there is none. */
export const extOf = (p: string): string => { const b = baseName(p), i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1).toLowerCase() : ''; };
/** Control characters (a newline in a file name would break a line-based protocol). */
export const hasControl = (p: string): boolean => /[\x00-\x1f\x7f]/.test(p);
