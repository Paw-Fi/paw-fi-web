import { useEffect, useState } from "react";

import { supabase } from "@/lib/supabase";

export interface UserCountMetric {
  currentValue: number;
}

export function useUserCount(refreshKey = 0): UserCountMetric {
  const [data, setData] = useState<UserCountMetric>({
    currentValue: 0,
  });

  useEffect(() => {
    const fetchData = async () => {
      try {
        const { count, error: countError } = await supabase
          .from("users")
          .select("*", { count: "exact", head: true });

        if (countError) return;

        setData({
          currentValue: count ?? 0,
        });
      } catch {
        // Silent error handling
      }
    };

    fetchData();
  }, [refreshKey]);

  return data;
}
