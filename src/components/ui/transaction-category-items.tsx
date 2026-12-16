import { SelectGroup, SelectItem, SelectLabel } from "@/components/ui/select";
import {
  categoryOptionArtwork,
  categoryOptionLabel,
  transactionCategoryGroups,
} from "@/lib/transaction-category-options";

export function TransactionCategoryItems({
  categories,
}: {
  categories: string[];
}) {
  return transactionCategoryGroups(categories).map((group) => (
    <SelectGroup key={group.key}>
      <SelectLabel>{categoryOptionLabel(group.key)}</SelectLabel>
      {group.categories.map((category) => {
        const artwork = categoryOptionArtwork(category);
        return (
          <SelectItem key={category} value={category}>
            <span className="flex items-center gap-2">
              {artwork && <img src={artwork} alt="" width={18} height={18} />}
              {categoryOptionLabel(category)}
            </span>
          </SelectItem>
        );
      })}
    </SelectGroup>
  ));
}
