// The default password given to a new account and set by an administrator
// password reset (business requirement, 2026-12-07). It is stored only as a
// bcrypt hash, always together with auth_users.must_reset_password = true, so
// the holder can open nothing but /change-password, and it can never be kept
// as the permanent password (lib/auth/password-policy.ts refuses it).
//
// Residual risk (accepted by the business): the value is the same for every
// account, so anyone who knows it can sign in to an account that has been
// created or reset but not yet used by its owner. Keep that window short:
// hand the account over right after creating or resetting it.
export const DEFAULT_PASSWORD = "123";
