# Ledger

A personal and household financial domain for recording expenses, external incomes, multi-source bill reconciliation, combined checkout payments, family-card spending, reimbursements, durable fixed assets, and household consumables across isolated spaces.

## Language

### Spaces and Membership

**Space**:
An isolated financial workspace that owns all ledger records, accounts, categories, attachments, and preferences under a single **Base Currency** and timezone.
_Avoid_: Tenant, workspace, org, book

**Personal Space**:
A private **Space** provisioned automatically for a **User** to manage individual finances.
_Avoid_: Private book, personal account

**Household Space**:
A shared **Space** created on demand so multiple **User** participants with active **Membership** can jointly record and review shared finances.
_Avoid_: Family group, shared book, team

**User**:
A registered person who owns a **Personal Space** and may hold a **Membership** in one or more **Household Space** workspaces.
_Avoid_: Account, profile, actor

**Membership**:
A **User**'s active association with a **Space**, granting access according to its assigned **Space Role**.
_Avoid_: Enrollment, seat, link

**Space Role**:
The permission level carried by a **Membership** in a **Space**—either Owner (administrative and ledger control) or Member (standard ledger participation).
_Avoid_: Permission group, access tier

**Base Currency**:
The single reporting currency configured for a **Space** into which foreign-currency amounts are converted for aggregation.
_Avoid_: Home currency, local currency, default currency

### Accounts and Cashflow

**Payment Channel**:
A checkout rail or payment platform through which a **Payment** is executed, distinct from the underlying **Funding Account**.
_Avoid_: Wallet, gateway, payment method

**Funding Account**:
The underlying source or destination of money—such as a debit card, credit card, cash reserve, stored-value balance, or investment account—debited or credited by a **Payment**, **Income**, **Refund**, or **Transfer**.
_Avoid_: Payment method, bank channel, wallet

**Transfer**:
A movement of funds between two **Funding Account** records in the same **Space**—such as a bank transfer, credit card repayment, wallet top-up, or investment subscription and redemption—that is excluded from **Income** and expense totals.
_Avoid_: Transaction, internal expense, repayment order

**Income**:
An external inflow of money into a **Space**—distinct from a **Transfer** or merchant **Refund**—classified as real income, realized investment income, shared recovery, or asset sale proceeds.
_Avoid_: Revenue, deposit, credit, inflow

**Beneficiary**:
A space-scoped person (optionally linked to a **User**) for whom spending is consumed or attributed on a **Payment** or **Order Item**, such as oneself or a family member.
_Avoid_: Consumer, spender, member tag, recipient profile

**Category**:
A two-level directional classification owned by a **Space**—scoped separately to expense or **Income**—that describes the spending purpose of an **Order Item** or the source of an **Income**.
_Avoid_: Tag, bucket, expense group

**Accounting Type**:
The accounting role of an **Order Item**—such as daily expense, fixed asset purchase, consumable purchase, or reimbursable advance—that determines how it enters reports and whether it relates to a **Fixed Asset**, **Consumable**, or **Reimbursement**.
_Avoid_: Record type, ledger kind, category type

### Purchasing and Reconciliation

**Payment**:
A single settlement composed of one or more **Payment Leg** components—optionally routed through a **Payment Channel** and attributed with a **Settlement Role** and **Beneficiary**—covering one **Order** or multiple **Order** records paid together in a combined checkout, with its out-of-pocket total equal to the sum of its own-funds **Funding Account** legs (which may be zero when fully covered by promotions, prepaid benefits, or third parties).
_Avoid_: Transaction, bill, charge

**Payment Leg**:
One funding or non-cash offset component of a **Payment**, representing either an own-funds outflow from a **Funding Account** or a non-cash reduction such as a channel promotion, bank promotion, prepaid benefit redemption, or third-party coverage.
_Avoid_: Split payment, funding line, discount item, tender

**Settlement Role**:
The payer relationship on a **Payment**—self, family card, or proxy pay—distinguishing direct personal spending from spending settled on behalf of a **Beneficiary**.
_Avoid_: Payer mode, card type, relationship flag

**Detail Status**:
The completeness state of a **Payment**'s item breakdown—either detailed or summary-only—allowing summary placeholders such as family-card charges to await later enrichment from higher-authority bills without entering the **Reconciliation Status** review queue.
_Avoid_: Enrichment flag, stub status, draft flag

**Order**:
A merchant-level purchase settled by a **Payment** that contains one or more **Order Item** lines.
_Avoid_: Purchase, receipt, transaction

**Order Item**:
The atomic accounting line inside an **Order** carrying its expense **Category**, **Accounting Type**, optional **Beneficiary** override, allocated net amount, and optional link to a **Fixed Asset**, **Consumable**, or **Reimbursement Item**; every **Order** has at least one **Order Item**.
_Avoid_: Line item, split, sub-order, entry

**Refund**:
A full or partial return of money from a merchant or platform that is either matched to an **Order Item**—reducing its **Net Expense** and potentially causing one or more linked **Reimbursement** claims to become over-reimbursed—or held in a candidate or unmatched state pending historical matching or manual linking.
_Avoid_: Credit, chargeback, reversal

**Reconciliation Status**:
The review state indicating whether a **Payment**, **Order**, **Order Item**, **Refund**, or **Income** is reconciled, held as a staged import, or requires human review due to allocation discrepancies, estimates, missing funding accounts, candidate or unmatched refunds, or **Source Authority** conflicts.
_Avoid_: Audit flag, sync status, approval status

**Net Expense**:
The out-of-pocket cost of an **Order Item**, calculated as its allocated payment amount minus any **Refund** principal and minus applicable **Reimbursement** deductions under the selected reporting basis.
_Avoid_: Total spend, gross cost, cash outflow

### Reimbursements and Attachments

**Reimbursement**:
A claim grouping one or more **Reimbursement Item** lines for expenses paid in advance on behalf of an employer or third party, progressing from draft through submission and payout to settlement whenever a subsequent **Refund** causes over-reimbursement.
_Avoid_: Expense report, claim ticket, advance

**Reimbursement Item**:
A link between a **Reimbursement** and an **Order Item** recording the claimed amount and reimbursed payout; bounded at submission by the **Order Item**'s remaining reimbursable net amount, though a later **Refund** can cause combined payouts across one or more **Reimbursement** claims to exceed it.
_Avoid_: Claim line, invoice split

**Attachment**:
A supporting document—such as a receipt image or invoice file—scoped to a **Space** and linked to a **Payment**, **Order**, **Order Item**, **Reimbursement**, or **Fixed Asset**.
_Avoid_: Upload, media, blob, file object

### Fixed Assets and Consumables

**Fixed Asset**:
A durable good tracked within a **Space**—optionally linked to an **Order Item**—for warranty coverage, lifecycle state (in use, idle, sold, retired, or returned), and amortized daily holding cost, excluded from recurring monthly expense totals.
_Avoid_: Equipment, property, inventory

**Consumable**:
A replenishable household item tracked for unopened stock quantity, open-to-finish usage cycles, and projected depletion date, counted as daily expense upon purchase rather than upon consumption.
_Avoid_: Supply, pantry item, asset

**Consumable Log**:
A dated lifecycle event recorded for a **Consumable**—such as restocking, opening a unit, finishing a unit, or adjusting stock—used to maintain stock counts and derive average consumption cycles.
_Avoid_: Usage record, stock adjustment, audit log

### Multi-Source Statements and Imports

**Import Batch**:
A grouped, chunked batch of external billing **Source Record** entries staged into a **Space** for preview, progressive enrichment, commitment, or conflict-aware rollback.
_Avoid_: Upload job, migration run, sync batch

**Source Record**:
An immutable raw billing line captured from an external merchant platform, **Payment Channel**, or bank statement together with its normalized matching keys and reconciliation disposition, preserved even when ignored as non-financial noise.
_Avoid_: Raw row, staging row, statement line, import log

**Source Authority**:
The layered precedence rule determining which external source wins during multi-source reconciliation—e-commerce bills over consumer bills over payer channel bills for item details, and bank statements over payment channels over e-commerce bills for actual debit, bank promotions, and settlement currency—while never silently overwriting manually edited or allocation-frozen records.
_Avoid_: Merge priority, sync precedence, overwrite rule
