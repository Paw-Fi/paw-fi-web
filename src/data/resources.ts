export interface Resource {
  id: string;
  name: string;
  description: string;
  longDescription?: string;
  link: string;
  category: string;
  logoUrl?: string;
  tags?: string[];
}

export const resources: Resource[] = [
  {
    id: "kopivo",
    name: "Kopivo",
    description: "t:resources.kopivo_is_a_multipurpose_ecosystem_of",
    longDescription: "t:resources.kopivo_is_a_multipurpose_ecosystem_of_2",
    link: "https://kopivo.com/",
    category: "t:resources.productivity",
    tags: ["PDF", "t:resources.invoices", "t:resources.media_optimization", "t:resources.developer_tools"],
  },
  {
    id: "liquify",
    name: "Liquify",
    description: "t:resources.liquify_is_a_forward_looking_budget_planner",
    longDescription: "t:resources.liquify_is_a_forward_looking_budget_planner_2",
    link: "https://getliquify.com/",
    category: "t:resources.budgeting",
    tags: ["t:resources.envelope_budgeting", "t:resources.monthly_planning", "t:resources.permission_to_spend", "t:resources.profiles"],
  },
  {
    id: "milbudget",
    name: "MilBudget",
    description: "t:resources.milbudget_is_a_budgeting_app_specifically_for",
    longDescription: "t:resources.milbudget_is_a_budgeting_app_specifically",
    link: "https://milbudget.app",
    category: "t:resources.budgeting",
    tags: ["t:resources.military", "t:resources.budgeting", "t:resources.benefits", "t:resources.pay_management"],
  },
];
