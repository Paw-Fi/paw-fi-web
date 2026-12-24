import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from '@/lib/supabase';
import { translateClient } from '@/i18n/client';

// Define types for payment method data
interface PaymentMethod {
  id: string;
  brand: string;
  last4: string;
  exp_month: number;
  exp_year: number;
}

// Fetcher function for payment methods
const fetchPaymentMethods = async (userId: string | undefined): Promise<{ payment_methods: PaymentMethod[] }> => {
  if (!userId) throw new Error(translateClient("app.user_id_is_required"));
  
  const { data, error } = await supabase.functions.invoke('manage-payment-method', {
    method: 'POST',
    body: { userId, action: 'list_payment_methods' }
  });
  
  if (error) {
    console.error("manage-payment-method failed:", error);
    throw new Error(translateClient("membership.fetch_payment_methods_failed"));
  }
  
  return data as { payment_methods: PaymentMethod[] };
};

// Mutation function for payment method operations
const managePaymentMethod = async ({ 
  userId, 
  action, 
  paymentMethodId 
}: { 
  userId: string; 
  action: string; 
  paymentMethodId?: string 
}) => {
  const { data, error } = await supabase.functions.invoke('manage-payment-method', {
    method: 'POST',
    body: { userId, action, paymentMethodId }
  });

  if (error) {
    console.error("manage-payment-method failed:", error);
    throw new Error(translateClient("membership.update_payment_method_failed"));
  }

  return data;
};

export function useManagePaymentMethod(userId: string | undefined) {
  const queryClient = useQueryClient();
  
  // Fetch payment methods
  const { data, error, isLoading } = useQuery<{ payment_methods: PaymentMethod[] }>({ 
    queryKey: ['paymentMethods', userId],
    queryFn: () => fetchPaymentMethods(userId),
    enabled: !!userId,
  });

  // Payment method mutation
  const { mutate, isPending: isMutating } = useMutation({
    mutationFn: managePaymentMethod,
    onSuccess: () => {
      // Invalidate and refetch payment methods after successful update
      queryClient.invalidateQueries({ queryKey: ['paymentMethods', userId] });
    },
  });

  // Helper functions for payment method actions
  const createSetupIntent = async () => {
    if (!userId) throw new Error(translateClient("app.user_id_is_required"));
    
    const { data, error } = await supabase.functions.invoke('manage-payment-method', {
      method: 'POST',
      body: { userId, action: 'create_setup_intent' }
    });
    
    if (error) {
      console.error("manage-payment-method failed:", error);
      throw new Error(translateClient("membership.setup_intent_failed"));
    }
    
    return data;
  };

  const updateDefaultPaymentMethod = async (paymentMethodId: string) => {
    if (!userId) throw new Error(translateClient("app.user_id_is_required"));
    
    const { data, error } = await supabase.functions.invoke('manage-payment-method', {
      method: 'POST',
      body: { userId, action: 'update_default_payment_method', paymentMethodId }
    });
    
    if (error) {
      console.error("manage-payment-method failed:", error);
      throw new Error(translateClient("membership.update_payment_method_failed"));
    }
    
    // Invalidate and refetch payment methods after successful update
    queryClient.invalidateQueries({ queryKey: ['paymentMethods', userId] });
    
    return data;
  };

  const detachPaymentMethod = async (paymentMethodId: string) => {
    if (!userId) throw new Error(translateClient("app.user_id_is_required"));
    
    const { data, error } = await supabase.functions.invoke('manage-payment-method', {
      method: 'POST',
      body: { userId, action: 'detach_payment_method', paymentMethodId }
    });
    
    if (error) {
      console.error("manage-payment-method failed:", error);
      throw new Error(translateClient("membership.detach_payment_method_failed"));
    }
    
    // Invalidate and refetch payment methods after successful removal
    queryClient.invalidateQueries({ queryKey: ['paymentMethods', userId] });
    
    return data;
  };

  const createPortalSession = async () => {
    if (!userId) throw new Error(translateClient("app.user_id_is_required"));
    
    const { data, error } = await supabase.functions.invoke('manage-payment-method', {
      method: 'POST',
      body: { userId, action: 'create_portal_session' }
    });
    
    if (error) {
      console.error("manage-payment-method failed:", error);
      throw new Error(translateClient("membership.billing_portal_failed"));
    }
    
    return data;
  };

  return {
    paymentMethods: data?.payment_methods || [],
    isLoading,
    error,
    isMutating,
    createSetupIntent,
    updateDefaultPaymentMethod,
    detachPaymentMethod,
    createPortalSession,
  };
}
