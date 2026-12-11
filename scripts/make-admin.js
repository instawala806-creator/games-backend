// Gives an existing account the admin role.
//
//   node scripts/make-admin.js someone@example.com
//
// There is deliberately no way here to create an account or set a password:
// an admin signs in through the ordinary login with their own credentials,
// so this project ships with no default admin login for anyone to find.
import { env } from '../src/config/env.js'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { User } from '../src/models/User.js'

const email = process.argv[2]?.trim().toLowerCase()
if (!email) {
  console.error('Usage: node scripts/make-admin.js <email>')
  process.exit(1)
}

await connectDb(env.MONGODB_URI, env.MONGODB_DB)
const user = await User.findOneAndUpdate(
  { email },
  { $set: { role: 'admin' }, $inc: { tokenVersion: 1 } }, // signs their old sessions out
  { returnDocument: 'after', projection: { email: 1, username: 1, role: 1 } },
).lean()

if (!user) {
  console.error(`No account with the email ${email}. Register it in the app first, then run this again.`)
  await disconnectDb()
  process.exit(1)
}
console.log(`${user.username} <${user.email}> is now an admin. Sign in again at /admin.`)
await disconnectDb()
