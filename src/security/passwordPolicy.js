// Password rules shared by sign-up and password change.
// Kept deliberately readable: length beats complexity, and the commonest
// passwords are refused outright.

export const PASSWORD_MIN = 10
export const PASSWORD_MAX = 72 // bcrypt only uses the first 72 bytes

const COMMON = new Set(
  `password password1 password123 passw0rd p@ssw0rd 123456 1234567 12345678 123456789 1234567890 0123456789
  qwerty qwerty123 qwertyuiop asdfghjkl zxcvbnm 1q2w3e4r 1qaz2wsx abc123 abcd1234 iloveyou welcome welcome1
  admin admin123 administrator letmein monkey dragon football baseball sunshine princess master superman
  starwars trustno1 whatever freedom shadow michael ninja mustang access hello123 india123 pakistan123
  dubai123 casino casino123 jackpot jackpot777 lucky777 777777 111111 000000 aaaaaa changeme secret`
    .split(/\s+/)
    .filter(Boolean),
)

/** Returns a list of human-readable problems; empty means the password is acceptable. */
export function passwordProblems(password, { username = '', email = '' } = {}) {
  const problems = []
  if (password.length < PASSWORD_MIN) problems.push(`Use at least ${PASSWORD_MIN} characters.`)
  if (password.length > PASSWORD_MAX) problems.push(`Use at most ${PASSWORD_MAX} characters.`)
  if (!/[a-z]/.test(password)) problems.push('Include a lowercase letter.')
  if (!/[A-Z]/.test(password)) problems.push('Include an uppercase letter.')
  if (!/[0-9]/.test(password)) problems.push('Include a number.')
  const lower = password.toLowerCase()
  if (COMMON.has(lower) || COMMON.has(lower.replace(/[^a-z0-9]/g, ''))) problems.push('This password is too common.')
  if (/(.)\1{3,}/.test(password)) problems.push('Avoid repeating the same character 4+ times.')
  const name = username.toLowerCase()
  const local = email.toLowerCase().split('@')[0]
  if ((name.length >= 3 && lower.includes(name)) || (local.length >= 3 && lower.includes(local))) {
    problems.push("Don't include your username or email.")
  }
  return problems
}
