import type {
  InteractiveContext,
  InteractiveIssue,
} from "./interactive-transaction-contract.ts";

export interface DestinationConflictChoice {
  label: string;
  /** Destination to resolve with; null means "cancel this input". */
  destination: { spaceId?: string; walletId?: string | null } | null;
}

/**
 * A destination conflict is decided by the user, never by a model: the
 * question and its choices come from the authorized context, and each choice
 * carries the exact destination the client sends back as resolvedDestination.
 * English copy here is a fallback; the app shows its own localized text.
 */
export function destinationConflictCorrection(
  issue: InteractiveIssue,
  context: InteractiveContext,
) {
  const conflict = issue.conflict!;
  const spaceName = (id: string) =>
    context.spaces.find((space) => space.id === id)?.name ?? id;
  const walletName = (id: string | null) =>
    id == null
      ? "No wallet"
      : context.wallets.find((wallet) => wallet.id === id)?.name ?? id;
  const selectedWallet = context.defaultWalletId;
  const cancel: DestinationConflictChoice = {
    label: "Cancel",
    destination: null,
  };
  let question: string;
  let choices: DestinationConflictChoice[];
  let selectedLabel: string;
  let requestedLabel: string | null = null;
  if (conflict.kind === "space") {
    const requested = conflict.requested!;
    selectedLabel = spaceName(context.defaultSpaceId);
    requestedLabel = spaceName(requested.spaceId);
    question =
      `This will be saved in ${spaceName(context.defaultSpaceId)}, but your input mentions ${spaceName(requested.spaceId)}. Where should it go?`;
    choices = [
      {
        label: spaceName(context.defaultSpaceId),
        destination: { spaceId: context.defaultSpaceId },
      },
      context.destinationPolicy?.pocketLocked
        ? cancel
        : {
          label: spaceName(requested.spaceId),
          destination: {
            spaceId: requested.spaceId,
            walletId: requested.walletId,
          },
        },
    ];
  } else if (conflict.kind === "wallet") {
    const requested = conflict.requested!;
    selectedLabel = walletName(selectedWallet);
    requestedLabel = walletName(requested.walletId);
    question =
      `You selected ${walletName(selectedWallet)}, but your input mentions ${walletName(requested.walletId)}. Which should it use?`;
    choices = [
      {
        label: walletName(selectedWallet),
        destination: { walletId: selectedWallet },
      },
      {
        label: walletName(requested.walletId),
        destination: { walletId: requested.walletId },
      },
    ];
  } else if (conflict.kind === "unavailable") {
    selectedLabel = walletName(selectedWallet);
    question = "The selected wallet is no longer available. Save without a wallet?";
    choices = [
      { label: "Save without a wallet", destination: { walletId: null } },
      cancel,
    ];
  } else {
    selectedLabel = walletName(selectedWallet);
    question = `${walletName(selectedWallet)} cannot hold ${conflict.currency ?? "this currency"}. Save without a wallet?`;
    choices = [
      { label: "Save without a wallet", destination: { walletId: null } },
      cancel,
    ];
  }
  if (new Set(choices.map((choice) => choice.label)).size !== choices.length) {
    choices = choices.map((choice, index) => ({
      ...choice,
      label: `${index + 1}. ${choice.label}`,
    }));
  }
  return {
    success: true,
    interactiveVersion: 1,
    requireCorrection: true,
    items: [],
    correction: {
      question,
      choices: choices.map((choice) => choice.label),
      allowCustomResponse: true,
      destinationConflict: {
        kind: conflict.kind,
        currency: conflict.currency ?? null,
        selectedLabel,
        requestedLabel,
        choices,
      },
    },
    language: context.language,
  };
}
