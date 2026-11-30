// Statements, kept by account. Every account has one owner.
export interface Statement {
  period: string;
  closing_balance_cents: number;
}
interface Account {
  owner: string; // the customer's opaque reference
  statements: Statement[];
}

const accounts = new Map<string, Account>();

export function addStatement(owner: string, accountId: string, statement: Statement) {
  const account = accounts.get(accountId) ?? { owner, statements: [] };
  if (account.owner !== owner) throw new Error("not_the_owner");
  account.statements.push(statement);
  accounts.set(accountId, account);
}

/** The statements of `accountId` when it belongs to `customerRef`; null otherwise (unknown and not-yours look the same). */
export function statementsFor(customerRef: string, accountId: string): Statement[] | null {
  const account = accounts.get(accountId);
  return account && account.owner === customerRef ? account.statements : null;
}
