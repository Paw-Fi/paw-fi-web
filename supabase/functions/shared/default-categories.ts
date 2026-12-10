// Default options for new transactions. The supported category registry also includes legacy keys.
export const DEFAULT_EXPENSE_CATEGORIES = {
  "groceries": "Groceries",
  "dining out": "Dining Out",
  "shopping": "Shopping",
  "rent": "Rent",
  "mortgage": "Mortgage",
  "utilities": "Utilities",
  "household": "Household",
  "home maintenance": "Home Maintenance",
  "insurance": "Insurance",
  "transportation": "Transport",
  "fuel gas": "Fuel",
  "car maintenance": "Car Maintenance",
  "travel": "Travel",
  "healthcare": "Healthcare",
  "fitness": "Fitness",
  "personal care": "Personal Care",
  "kids": "Kids",
  "pets": "Pets",
  "business expenses": "Work & Business",
  "education": "Education",
  "entertainment": "Entertainment",
  "subscriptions": "Subscriptions",
  "gifts and donations": "Gifts & Donations",
  "debt payments": "Debt Payments",
  "taxes and fees": "Taxes & Fees",
  "other": "Other",
} as const;

export const DEFAULT_INCOME_CATEGORIES = {
  "salary": "Salary",
  "bonus and tips": "Bonus & Tips",
  "freelance income": "Freelance Income",
  "rental income": "Rental Income",
  "investment income": "Investment Income",
  "pension": "Pension",
  "cashback": "Cashback",
  "refunds": "Refunds",
  "income": "Other Income",
} as const;

export const SPECIAL_CATEGORIES = {
  "savings": "Savings",
  "investments": "Investments",
  "transfers": "Transfers",
  "uncategorized": "Uncategorized",
} as const;

// These options retain the transaction types supported by the existing registry.
export const EXPENSE_SPECIAL_CATEGORY_KEYS = [
  "savings",
  "transfers",
  "uncategorized",
] as const;

export const INCOME_SPECIAL_CATEGORY_KEYS = ["transfers", "investments"] as const;

export const DEFAULT_CATEGORY_LABELS = {
  ...DEFAULT_EXPENSE_CATEGORIES,
  ...DEFAULT_INCOME_CATEGORIES,
  ...SPECIAL_CATEGORIES,
} as const;
