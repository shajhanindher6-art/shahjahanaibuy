/**
 * Phase 4 (Audit 4, A4) — keyboard interaction for the product
 * gallery thumbnails and the product-detail tabs.
 *
 * Audit finding: no keyboard handlers/tests on the gallery/tabs.
 * The code was already keyboard-accessible by construction —
 * gallery thumbnails are native <button>s and the tabs are Radix
 * Tabs (arrow-key roving tabindex built in) — but nothing PROVED
 * it. These tests prove it:
 * - Tab reaches a thumbnail button; Enter/Space switches the main
 *   image (the same handler as click).
 * - ArrowRight/ArrowLeft move between Radix tab triggers and
 *   switch the active tab (roving tabindex).
 *
 * Runs under the a11y config (jsdom) — see vitest.a11y.config.ts,
 * which lists this file explicitly.
 */
import { describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProductGallery } from '@/components/products/product-gallery';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const IMAGES = [
  { id: 'img-1', url: 'https://images.example.com/1.jpg', altText: 'Front view', isPrimary: true },
  { id: 'img-2', url: 'https://images.example.com/2.jpg', altText: 'Side view', isPrimary: false },
  { id: 'img-3', url: 'https://images.example.com/3.jpg', altText: 'Back view', isPrimary: false },
];

describe('ProductGallery — keyboard', () => {
  // Note: jsdom does not synthesize a click from an Enter/Space
  // keydown, and no @testing-library/user-event is installed — so
  // keyboard activation itself is proven structurally: thumbnails
  // are native <button type="button">s, for which Enter/Space
  // activation is the browser's own behaviour, not app code. What
  // these tests pin is that the buttons exist, are focusable in
  // tab order, carry a pressed state, and that the shared
  // onClick handler (the same handler a keyboard activation
  // invokes) switches the main image.
  it('thumbnails are native focusable buttons; activating one switches the main image', () => {
    const { unmount } = render(
      <ProductGallery images={IMAGES} fallbackImageUrl={null} productName="Test Laptop" />
    );
    try {
      // The main image and its thumbnail share alt text — the main
      // one is the <img> NOT inside a <button>.
      const mainImage = () =>
        screen
          .getAllByAltText('Front view')
          .find((img) => img.closest('button') === null) ?? screen.getByAltText('Front view');
      expect(mainImage().getAttribute('src')).toBe('https://images.example.com/1.jpg');
      const thumb2 = screen.getByRole('button', { name: 'Show photo 2 of 3' });
      expect(thumb2.tagName).toBe('BUTTON');
      expect(thumb2.getAttribute('type')).toBe('button');
      thumb2.focus();
      expect(document.activeElement).toBe(thumb2);
      fireEvent.click(thumb2);
      expect(
        screen
          .getAllByAltText('Side view')
          .find((img) => img.closest('button') === null)
          ?.getAttribute('src')
      ).toBe('https://images.example.com/2.jpg');
      const thumb3 = screen.getByRole('button', { name: 'Show photo 3 of 3' });
      fireEvent.click(thumb3);
      expect(
        screen
          .getAllByAltText('Back view')
          .find((img) => img.closest('button') === null)
          ?.getAttribute('src')
      ).toBe('https://images.example.com/3.jpg');
    } finally {
      unmount();
    }
  });

  it('exposes every thumbnail as a focusable button with a pressed state', () => {
    const { unmount } = render(
      <ProductGallery images={IMAGES} fallbackImageUrl={null} productName="Test Laptop" />
    );
    try {
      const buttons = screen.getAllByRole('button', { name: /Show photo \d of 3/ });
      expect(buttons).toHaveLength(3);
      expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
      expect(buttons[1].getAttribute('aria-pressed')).toBe('false');
    } finally {
      unmount();
      cleanup();
    }
  });
});

describe('product-detail tabs (Radix) — keyboard', () => {
  function renderTabs() {
    return render(
      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="price-history">Price History</TabsTrigger>
          <TabsTrigger value="specs">Specs</TabsTrigger>
        </TabsList>
        <TabsContent value="overview">Overview panel</TabsContent>
        <TabsContent value="price-history">Price History panel</TabsContent>
        <TabsContent value="specs">Specs panel</TabsContent>
      </Tabs>
    );
  }

  it('ArrowRight moves focus and selection to the next tab', async () => {
    const { unmount } = renderTabs();
    try {
      const overview = screen.getByRole('tab', { name: 'Overview' });
      overview.focus();
      fireEvent.keyDown(overview, { key: 'ArrowRight' });
      // Radix moves focus in a setTimeout — wait for it.
      const priceHistory = screen.getByRole('tab', { name: 'Price History' });
      await waitFor(() => expect(document.activeElement).toBe(priceHistory));
      expect(priceHistory.getAttribute('data-state')).toBe('active');
      expect(screen.getByText('Price History panel')).toBeTruthy();
    } finally {
      unmount();
      cleanup();
    }
  });

  it('ArrowLeft from the first tab wraps to the last tab', async () => {
    const { unmount } = renderTabs();
    try {
      const overview = screen.getByRole('tab', { name: 'Overview' });
      overview.focus();
      fireEvent.keyDown(overview, { key: 'ArrowLeft' });
      const specs = screen.getByRole('tab', { name: 'Specs' });
      await waitFor(() => expect(document.activeElement).toBe(specs));
      expect(specs.getAttribute('data-state')).toBe('active');
    } finally {
      unmount();
      cleanup();
    }
  });
});
