import { useEffect, useState } from "react";

import { supabase } from "@/lib/supabase";

export interface MessageAnalytics {
  dailyData: { date: string; whatsapp: number; telegram: number }[];
}

export function useMessageAnalytics(refreshKey = 0): MessageAnalytics {
  const [data, setData] = useState<MessageAnalytics>({
    dailyData: [],
  });

  useEffect(() => {
    const fetchData = async () => {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

      try {
        const { data: recentRows, error: recentError } = await supabase
          .from("chat_messages")
          .select("timestamp, chat_sessions!inner(channel)")
          .gte("timestamp", thirtyDaysAgo);

        if (recentError) return;

        // Aggregate by date and channel
        const dateCounts = new Map<string, { whatsapp: number; telegram: number }>();

        for (const row of recentRows || []) {
          const date = new Date(row.timestamp).toISOString().split("T")[0];
          if (!dateCounts.has(date)) {
            dateCounts.set(date, { whatsapp: 0, telegram: 0 });
          }
          const counts = dateCounts.get(date)!;
          const channel = (row.chat_sessions as { channel?: string })?.channel;
          if (channel === "whatsapp") {
            counts.whatsapp++;
          } else if (channel === "telegram") {
            counts.telegram++;
          }
        }

        // Fill in missing dates
        const dailyData: { date: string; whatsapp: number; telegram: number }[] = [];
        for (let i = 29; i >= 0; i--) {
          const date = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
          const counts = dateCounts.get(date) || { whatsapp: 0, telegram: 0 };
          dailyData.push({ date, ...counts });
        }

        setData({ dailyData });
      } catch {
        // Silent error handling
      }
    };

    fetchData();
  }, [refreshKey]);

  return data;
}
