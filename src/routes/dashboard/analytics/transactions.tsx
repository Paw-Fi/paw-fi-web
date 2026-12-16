import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/contexts/auth-context";
import {
  categoryOptionColor,
  categoryOptionLabel,
  transactionCategoryOptions,
} from "@/lib/transaction-category-options";
import { TransactionCategoryItems } from "@/components/ui/transaction-category-items";
import { format, parseISO, subDays } from "date-fns";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Search,
  ArrowLeft,
  Trash2,
  Tag,
  SlidersHorizontal,
} from "lucide-react";

export const Route = createFileRoute("/dashboard/analytics/transactions")({
  component: RouteComponent,
});

interface ContactRow {
  id: string;
  user_id: string | null;
  phone_e164: string;
  verified: boolean;
  preferred_currency: string | null;
}
interface ExpenseRow {
  id: string;
  contact_id: string;
  date: string;
  amount_cents: number;
  currency: string | null;
  category: string | null;
  type: "expense" | "income" | null;
  created_at: string;
  raw_text?: string | null;
}

function cents(n: number | null | undefined) {
  return Math.round(Number(n || 0));
}
function money(centsValue: number, cur = "USD") {
  const sym: Record<string, string> = {
    USD: "$",
    EUR: "€",
    GBP: "£",
    JPY: "¥",
    AUD: "A$",
    CAD: "C$",
    SGD: "S$",
    HKD: "HK$",
    INR: "₹",
  };
  return `${sym[cur.toUpperCase()] || "$"}${(centsValue / 100).toFixed(2)}`;
}
function dstr(d: Date) {
  return format(d, "yyyy-MM-dd");
}
function dayLabel(s: string) {
  return format(parseISO(s), "MMM d");
}

// Generate consistent colors for categories
function getCategoryColor(category: string, index: number): string {
  const colors = [
    "hsl(var(--chart-primary))", // Purple
    "#10B981", // Green (success)
    "#3B82F6", // Blue
    "#F59E0B", // Amber/Orange
    "#EF4444", // Red (danger)
    "#EC4899", // Pink
    "#8B5CF6", // Violet
    "#14B8A6", // Teal
    "#F97316", // Orange
    "#06B6D4", // Cyan
  ];

  // Use category name to generate consistent index
  const hash = category
    .split("")
    .reduce((acc, char) => acc + char.charCodeAt(0), 0);
  return categoryOptionColor(category) ?? colors[hash % colors.length];
}

function RouteComponent() {
  const { user, isAuthenticated } = useAuth();
  const queryClient = useQueryClient();
  const [searchQuery, setSearchQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<
    "date-desc" | "date-asc" | "amount-desc" | "amount-asc"
  >("date-desc");
  const [editExpenseOpen, setEditExpenseOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<ExpenseRow | null>(null);
  const [editCategory, setEditCategory] = useState("");
  const [manageCategoriesOpen, setManageCategoriesOpen] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState("");

  const today = dstr(new Date());
  const from = dstr(subDays(new Date(), 90)); // Last 90 days
  const to = today;

  // Contact
  const contactQ = useQuery({
    queryKey: ["contactByUser", user?.id],
    enabled: !!user?.id && isAuthenticated,
    staleTime: 300_000,
    queryFn: async (): Promise<ContactRow | null> => {
      const { data, error } = await supabase
        .from("user_contacts")
        .select("id,user_id,phone_e164,verified,preferred_currency")
        .eq("user_id", user!.id)
        .eq("verified", true)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const contactId = contactQ.data?.id;
  const currency = contactQ.data?.preferred_currency || "USD";

  // Expenses
  const expensesQ = useQuery({
    queryKey: ["expenses", contactId, from, to],
    enabled: !!contactId,
    staleTime: 60_000,
    queryFn: async (): Promise<ExpenseRow[]> => {
      const { data, error } = await supabase
        .from("expenses")
        .select(
          "id,contact_id,date,amount_cents,currency,category,type,created_at,raw_text",
        )
        .eq("contact_id", contactId)
        .gte("date", from)
        .lte("date", to)
        .order("date", { ascending: true });
      if (error) throw error;
      return data || [];
    },
  });

  // Categories
  const allCategories = useMemo(() => {
    const set = new Set<string>();
    for (const e of expensesQ.data || [])
      set.add((e.category || "uncategorized").toLowerCase());
    return ["all", ...Array.from(set).sort()];
  }, [expensesQ.data]);

  const categoryFilterOptions = transactionCategoryOptions("all", [
    ...allCategories,
    categoryFilter,
  ]);
  const activeTransactionType =
    editingExpense?.type === "income" ? "income" : "expense";
  const categoryNamesForType = (type: "expense" | "income") =>
    (expensesQ.data ?? [])
      .filter((row) => (row.type === "income" ? "income" : "expense") === type)
      .map((row) => row.category?.trim().toLowerCase() || "");
  const editOptions = transactionCategoryOptions(activeTransactionType, [
    ...categoryNamesForType(activeTransactionType),
    editCategory,
  ]);

  // Filtered and sorted expenses
  const processedExpenses = useMemo(() => {
    let filtered = expensesQ.data || [];

    // Filter by search
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      filtered = filtered.filter(
        (e) =>
          (e.category || "uncategorized").toLowerCase().includes(q) ||
          e.date.includes(q) ||
          money(cents(e.amount_cents), e.currency || currency)
            .toLowerCase()
            .includes(q) ||
          (e.raw_text || "").toLowerCase().includes(q),
      );
    }

    // Filter by category
    if (categoryFilter !== "all") {
      filtered = filtered.filter(
        (e) => (e.category || "uncategorized").toLowerCase() === categoryFilter,
      );
    }

    // Sort
    const sorted = [...filtered].sort((a, b) => {
      if (sortBy === "date-desc") return b.date.localeCompare(a.date);
      if (sortBy === "date-asc") return a.date.localeCompare(b.date);
      if (sortBy === "amount-desc")
        return cents(b.amount_cents) - cents(a.amount_cents);
      if (sortBy === "amount-asc")
        return cents(a.amount_cents) - cents(b.amount_cents);
      return 0;
    });

    return sorted;
  }, [expensesQ.data, searchQuery, categoryFilter, sortBy, currency]);

  // Group by date
  const groupedExpenses = useMemo(() => {
    const byDate = new Map<string, ExpenseRow[]>();
    for (const exp of processedExpenses) {
      const arr = byDate.get(exp.date) || [];
      arr.push(exp);
      byDate.set(exp.date, arr);
    }
    return Array.from(byDate.entries());
  }, [processedExpenses]);

  // Stats
  const totalSpent = useMemo(() => {
    return processedExpenses.reduce((sum, e) => sum + cents(e.amount_cents), 0);
  }, [processedExpenses]);

  if (!isAuthenticated) {
    return (
      <div className="mx-auto min-h-screen max-w-7xl px-4 py-8 sm:px-8">
        <p className="text-muted-foreground">
          Please sign in to view transactions.
        </p>
      </div>
    );
  }

  return (
    <div className="bg-moneko-background min-h-screen">
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-8">
        {/* Header */}
        <div className="mb-6 flex items-center gap-4">
          <Link
            to="/dashboard/analytics"
            className="text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-5 w-5" />
          </Link>
          <div>
            <h1 className="text-foreground text-3xl font-light">
              All Transactions
            </h1>
            <p className="text-muted-foreground">
              {processedExpenses.length} transaction
              {processedExpenses.length !== 1 ? "s" : ""} • Total:{" "}
              {money(totalSpent, currency)}
            </p>
          </div>
        </div>

        <Card className="rounded-3xl">
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-xl">Transactions</CardTitle>
                <CardDescription>
                  Search, filter, and manage your expenses
                </CardDescription>
              </div>
              <Dialog
                open={manageCategoriesOpen}
                onOpenChange={setManageCategoriesOpen}
              >
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-full"
                  onClick={() => setManageCategoriesOpen(true)}
                >
                  <Tag className="mr-1.5 h-4 w-4" />
                  Categories
                </Button>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Manage Categories</DialogTitle>
                    <DialogDescription>
                      Add or remove expense categories.
                    </DialogDescription>
                  </DialogHeader>
                  <div className="space-y-4 py-4">
                    <div>
                      <Label htmlFor="new-category">Add New Category</Label>
                      <div className="mt-1.5 flex gap-2">
                        <Input
                          id="new-category"
                          placeholder="e.g., Entertainment, Healthcare"
                          value={newCategoryName}
                          onChange={(e) => setNewCategoryName(e.target.value)}
                        />
                        <Button
                          onClick={async () => {
                            if (!newCategoryName.trim() || !contactId) return;
                            const { error } = await supabase
                              .from("expense_categories")
                              .insert({
                                contact_id: contactId,
                                name: newCategoryName.trim().toLowerCase(),
                                is_default: false,
                              });
                            if (!error) {
                              queryClient.invalidateQueries({
                                queryKey: ["expenses", contactId],
                              });
                              setNewCategoryName("");
                            }
                          }}
                        >
                          Add
                        </Button>
                      </div>
                    </div>
                    <div>
                      <Label>Existing Categories</Label>
                      <div className="mt-2 max-h-[300px] space-y-2 overflow-y-auto">
                        {allCategories
                          .filter((c) => c !== "all")
                          .map((cat) => (
                            <div
                              key={cat}
                              className="bg-subtle-background flex items-center justify-between rounded-lg p-2"
                            >
                              <span className="text-sm capitalize">{cat}</span>
                            </div>
                          ))}
                      </div>
                    </div>
                  </div>
                  <DialogFooter>
                    <Button onClick={() => setManageCategoriesOpen(false)}>
                      Done
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </div>
          </CardHeader>
          <CardContent>
            {/* Filters */}
            <div className="mb-6 space-y-4">
              <div className="relative">
                <Search className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
                <Input
                  placeholder="Search transactions..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-9"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={categoryFilter}
                  onValueChange={setCategoryFilter}
                >
                  <SelectTrigger className="w-[180px]">
                    <SelectValue placeholder="All categories" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All categories</SelectItem>
                    <TransactionCategoryItems
                      categories={categoryFilterOptions}
                    />
                  </SelectContent>
                </Select>
                <Select
                  value={sortBy}
                  onValueChange={(v) => setSortBy(v as any)}
                >
                  <SelectTrigger className="w-[180px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="date-desc">Newest first</SelectItem>
                    <SelectItem value="date-asc">Oldest first</SelectItem>
                    <SelectItem value="amount-desc">Highest amount</SelectItem>
                    <SelectItem value="amount-asc">Lowest amount</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Transactions list */}
            {!processedExpenses.length ? (
              <div className="text-muted-foreground py-12 text-center">
                {searchQuery || categoryFilter !== "all"
                  ? "No transactions match your filters."
                  : "No transactions yet."}
              </div>
            ) : (
              <div className="space-y-6">
                {groupedExpenses.map(([date, expenses]) => {
                  const dayTotal = expenses.reduce(
                    (s, e) => s + cents(e.amount_cents),
                    0,
                  );
                  const isToday = date === today;
                  const isYesterday = date === dstr(subDays(new Date(), 1));
                  const label = isToday
                    ? "Today"
                    : isYesterday
                      ? "Yesterday"
                      : dayLabel(date);

                  return (
                    <div key={date}>
                      <div className="mb-3 flex items-center justify-between">
                        <h3 className="text-foreground text-sm font-medium">
                          {label}
                        </h3>
                        <span className="text-muted-foreground text-sm">
                          {money(dayTotal, currency)}
                        </span>
                      </div>
                      <div className="space-y-2">
                        {expenses.map((exp) => (
                          <div
                            key={exp.id}
                            className="bg-card-bg border-subtle-border hover:border-primary/50 flex cursor-pointer items-center justify-between rounded-xl border p-3 transition-colors"
                            onClick={() => {
                              setEditingExpense(exp);
                              setEditCategory(
                                exp.category?.trim().toLowerCase() ||
                                  (exp.type === "income"
                                    ? "income"
                                    : "uncategorized"),
                              );
                              setEditExpenseOpen(true);
                            }}
                          >
                            <div className="flex items-center gap-3">
                              <div
                                className="flex h-10 w-10 items-center justify-center rounded-full"
                                style={{
                                  backgroundColor:
                                    getCategoryColor(
                                      exp.category || "uncategorized",
                                      0,
                                    ) + "20",
                                }}
                              >
                                <span
                                  className="text-sm font-medium uppercase"
                                  style={{
                                    color: getCategoryColor(
                                      exp.category || "uncategorized",
                                      0,
                                    ),
                                  }}
                                >
                                  {(exp.category || "U")[0]}
                                </span>
                              </div>
                              <div>
                                <div className="text-sm font-medium">
                                  {categoryOptionLabel(
                                    exp.category || "uncategorized",
                                  )}
                                </div>
                                <div className="text-muted-foreground text-xs">
                                  {format(parseISO(exp.created_at), "HH:mm")}
                                </div>
                              </div>
                            </div>
                            <div className="text-right">
                              <div className="text-sm font-medium">
                                {money(
                                  cents(exp.amount_cents),
                                  exp.currency || currency,
                                )}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Edit Dialog */}
        <Dialog open={editExpenseOpen} onOpenChange={setEditExpenseOpen}>
          <DialogContent className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>Transaction Details</DialogTitle>
              <DialogDescription>
                View details, update category, or delete this expense.
              </DialogDescription>
            </DialogHeader>
            {editingExpense && (
              <div className="space-y-4 py-4">
                <div className="bg-subtle-background space-y-3 rounded-lg p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground text-sm">
                      Amount
                    </span>
                    <span className="text-2xl font-medium">
                      {money(
                        cents(editingExpense.amount_cents),
                        editingExpense.currency || currency,
                      )}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground text-sm">Date</span>
                    <span className="text-sm font-medium">
                      {format(parseISO(editingExpense.date), "MMM d, yyyy")}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground text-sm">Time</span>
                    <span className="text-sm">
                      {format(parseISO(editingExpense.created_at), "HH:mm:ss")}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground text-sm">
                      Currency
                    </span>
                    <span className="text-sm">
                      {editingExpense.currency || "USD"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground text-sm">
                      Transaction ID
                    </span>
                    <span className="text-muted-foreground font-mono text-xs">
                      {editingExpense.id.slice(0, 8)}...
                    </span>
                  </div>
                </div>

                {editingExpense.raw_text && (
                  <div>
                    <Label className="text-muted-foreground text-xs">
                      Message
                    </Label>
                    <div className="bg-muted/50 border-subtle-border mt-1.5 rounded-lg border p-3">
                      <p className="text-sm whitespace-pre-wrap">
                        {editingExpense.raw_text}
                      </p>
                    </div>
                  </div>
                )}

                <div>
                  <Label htmlFor="edit-category">Category</Label>
                  <Select value={editCategory} onValueChange={setEditCategory}>
                    <SelectTrigger className="mt-1.5">
                      <SelectValue placeholder="Select category" />
                    </SelectTrigger>
                    <SelectContent>
                      <TransactionCategoryItems categories={editOptions} />
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
            <DialogFooter className="flex justify-between">
              <Button
                variant="destructive"
                size="sm"
                onClick={async () => {
                  if (!editingExpense || !contactId) return;
                  const { error } = await supabase
                    .from("expenses")
                    .delete()
                    .eq("id", editingExpense.id);
                  if (!error) {
                    queryClient.invalidateQueries({
                      queryKey: ["expenses", contactId],
                    });
                    setEditExpenseOpen(false);
                    setEditingExpense(null);
                  }
                }}
              >
                <Trash2 className="mr-1.5 h-4 w-4" />
                Delete
              </Button>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  onClick={() => setEditExpenseOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  onClick={async () => {
                    if (!editingExpense || !contactId) return;
                    const { error } = await supabase
                      .from("expenses")
                      .update({ category: editCategory.toLowerCase() })
                      .eq("id", editingExpense.id);
                    if (!error) {
                      queryClient.invalidateQueries({
                        queryKey: ["expenses", contactId],
                      });
                      setEditExpenseOpen(false);
                      setEditingExpense(null);
                    }
                  }}
                >
                  Save Changes
                </Button>
              </div>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}
