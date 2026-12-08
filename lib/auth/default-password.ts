// The default password given to a new account and set by an administrator
// password reset (business requirement, 2026-12-07). It is stored only as a
// bcrypt hash, together with auth_users.must_reset_password = true. Since the
// IT Manager's decision of 2026-12-08 ("Keep 123 for all for now. Upon request
// we can change for them.") that flag is stored but NOT enforced: the user
// signs in and works normally. A change is optional (/change-password), and
// the policy there still refuses 123 as the chosen new password.
//
// Residual risk (accepted by the business): the value is the same for every
// account and nobody is made to change it, so anyone who knows the
// convention and a user's email or Employee ID can sign in as that user.
export const DEFAULT_PASSWORD = "123";
