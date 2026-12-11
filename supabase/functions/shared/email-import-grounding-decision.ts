export interface GroundedTransaction extends Record<string, unknown> {
  amount: number;
  currency: string;
}

export interface ImportFieldRepair {
  field: "currency";
  from: string | null;
  to: string;
  evidence: string;
}

export interface ImportReviewChoice {
  id: string;
  value: string | number;
  label: string;
  evidence: string;
}

export interface ImportReviewIssue {
  field: "amount" | "currency" | "type" | "date";
  code: string;
  choices: ImportReviewChoice[];
}

export type ImportGroundingDecision =
  | { kind: "accept"; transaction: GroundedTransaction }
  | {
    kind: "auto_repair";
    transaction: GroundedTransaction;
    repairs: ImportFieldRepair[];
  }
  | {
    kind: "review";
    candidate: GroundedTransaction;
    issues: ImportReviewIssue[];
  }
  | { kind: "reject"; reasons: string[] };
