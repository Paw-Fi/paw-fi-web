import { toast } from "react-toastify";

import { requestToastRegion } from "@/lib/toast-region";

// Whoever imports this can show a toast, so the root now loads the place where
// they appear. Pages without toasts never load the library. Toasts shown before
// that place is ready wait for it.
requestToastRegion();

export { toast };
