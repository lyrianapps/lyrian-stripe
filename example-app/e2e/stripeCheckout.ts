import { expect, type FrameLocator, type Page } from "@playwright/test";

const EMBEDDED_FORM_FRAME = 'iframe[title="Secure embedded form frame"]';

/**
 * Stripe Checkout's payment form (card, expiry, CVC, name, ZIP, Link opt-in,
 * submit button) now renders inside an iframe titled "Secure embedded form
 * frame"; older layouts rendered it directly on the page. Waits for the card
 * number field in either place and returns the scope that contains the form.
 *
 * Stripe Checkout's first paint can take 20-30s on cold CI runs.
 */
export async function stripeCheckoutForm(
  page: Page,
  timeout = 45000,
): Promise<Page | FrameLocator> {
  const frame = page.frameLocator(EMBEDDED_FORM_FRAME).first();
  const inFrame = frame.getByRole("textbox", { name: "Card number" });
  const onPage = page.getByRole("textbox", { name: "Card number" });

  let scope: Page | FrameLocator | undefined;
  await expect
    .poll(
      async () => {
        if (await inFrame.isVisible().catch(() => false)) scope = frame;
        else if (await onPage.isVisible().catch(() => false)) scope = page;
        return scope !== undefined;
      },
      {
        message: "Stripe Checkout card number field never appeared",
        timeout,
      },
    )
    .toBe(true);
  return scope!;
}
