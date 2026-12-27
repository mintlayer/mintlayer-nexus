declare namespace App {
  interface Locals {
    /** Selected file identity captured before rendering wallet-dependent data. */
    walletId?: string;
    /** Request-local account directory, populated after active identity verification. */
    accounts?: import('./lib/accounts').AccountContext;
    /** Concrete account authorized for this request, never an aggregate. */
    targetAccount?: number;
  }
}
