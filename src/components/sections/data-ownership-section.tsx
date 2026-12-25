import { Badge } from "@/components/ui/badge";
import { FileSpreadsheet, Trash2, ShieldCheck } from "lucide-react";
import { BACKUP_DAYS } from "@/data/legal";
import { useT } from "@/i18n/react";

export function DataOwnershipSection() {
  const t = useT("home");
  return (
    <section className="container px-4 py-24 mx-auto border-t border-slate-100 dark:border-slate-800">
      <div className="max-w-4xl mx-auto space-y-12">
        <div className="text-center">
          <div className="inline-flex items-center gap-2 mb-4">
            <Badge variant="outline" className="bg-blue-50 dark:bg-blue-900/10 text-blue-600 dark:text-blue-400 border-blue-100 dark:border-blue-800">
              <ShieldCheck className="w-3 h-3 mr-1" />
              {t("your_data_your_rules")}
            </Badge>
          </div>
          <h2 className="text-3xl font-bold text-slate-900 dark:text-white mb-4">{t("complete_control_zero_lock_in")}</h2>
          <p className="text-slate-600 dark:text-slate-400 max-w-2xl mx-auto">
            {t("we_believe_your_financial_data_is_yours")}
          </p>
        </div>

        <div className="grid md:grid-cols-2 gap-6">
          {/* Export Card */}
          <div className="p-8 rounded-3xl bg-gray-50 dark:bg-gray-900 border border-gray-100 dark:border-gray-800 flex flex-col items-center text-center">
            <div className="w-14 h-14 bg-white dark:bg-black rounded-2xl border border-gray-200 dark:border-gray-800 flex items-center justify-center mb-6 shadow-sm">
              <FileSpreadsheet className="w-7 h-7 text-green-600 dark:text-green-400" />
            </div>
            <h3 className="text-xl font-bold text-slate-900 dark:text-white mb-3">{t("export_to_excel")}</h3>
            <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
              {t("download_your_full_transaction_history_as_xlsx")}
            </p>
          </div>

          {/* Delete Card */}
          <div className="p-8 rounded-3xl bg-gray-50 dark:bg-gray-900 border border-gray-100 dark:border-gray-800 flex flex-col items-center text-center">
            <div className="w-14 h-14 bg-white dark:bg-black rounded-2xl border border-gray-200 dark:border-gray-800 flex items-center justify-center mb-6 shadow-sm">
              <Trash2 className="w-7 h-7 text-red-500" />
            </div>
            <h3 className="text-xl font-bold text-slate-900 dark:text-white mb-3">{t("one_click_wipe")}</h3>
            <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
              {t("if_you_decide_to_leave_you_can", { days: BACKUP_DAYS })}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
