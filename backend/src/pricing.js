// One pricing rulebook for every artist. Only each artist's own prices differ.
// All money is stored and calculated in paise (integer), never float rupees.

const SIZE_MULTIPLIERS = {
  SMALL: 1,
  MEDIUM: 1.35,
  LARGE: 1.8,
  EXTRA_LARGE: 2.4,
};

// Fixed platform-wide add-on prices in paise.
const ADDONS = {
  custom_name: { label: "Custom name / text", pricePaise: 19900 },
  photo: { label: "Photo inside resin", pricePaise: 29900 },
  led_light: { label: "LED light base", pricePaise: 49900 },
  extra_flowers: { label: "Extra flowers", pricePaise: 34900 },
  gift_box: { label: "Premium gift box", pricePaise: 24900 },
};

function calculatePrice({ service, artist, size = "MEDIUM", addons = [], urgent = false }) {
  const multiplier = SIZE_MULTIPLIERS[size];
  if (!multiplier) throw new Error("Invalid size");

  const basePaise = Math.round(Number(service.basePricePaise) * multiplier);
  const safeAddons = Array.isArray(addons) ? addons : [];
  const selectedAddons = [...new Set(safeAddons)].map((key) => {
    const addon = ADDONS[key];
    if (!addon) throw new Error(`Invalid add-on: ${key}`);
    return { key, ...addon };
  });
  const addonsPaise = selectedAddons.reduce((sum, a) => sum + a.pricePaise, 0);
  const urgentPaise = urgent ? Math.round((basePaise + addonsPaise) * 0.2) : 0;
  const productAmountPaise = basePaise + addonsPaise + urgentPaise;

  const freeDeliveryAbovePaise = Number(artist.freeDeliveryAbovePaise ?? 299900);
  const deliveryChargePaise = Number(artist.deliveryChargePaise ?? 14900);
  const advancePercent = Number(artist.advancePercent ?? 50);

  const deliveryPaise =
    productAmountPaise >= freeDeliveryAbovePaise ? 0 : deliveryChargePaise;
  const totalPaise = productAmountPaise + deliveryPaise;
  const advanceDuePaise = Math.round((totalPaise * advancePercent) / 100);

  // Platform fee: 5.5% of product amount only. No fee on delivery charge.
  // Payment gateway charges are included inside the 5.5%; never deducted separately from the artist.
  const feePercent = Number(process.env.PLATFORM_FEE_PERCENT || 5.5);
  const platformFeePaise = Math.round((productAmountPaise * feePercent) / 100);
  const artistAmountPaise = totalPaise - platformFeePaise;

  return {
    size,
    basePaise,
    addons: selectedAddons,
    addonsPaise,
    urgentPaise,
    productAmountPaise,
    deliveryPaise,
    totalPaise,
    advanceDuePaise,
    remainingPaise: totalPaise - advanceDuePaise,
    platformFeePaise,
    artistAmountPaise,
    feePercent,
  };
}

module.exports = { SIZE_MULTIPLIERS, ADDONS, calculatePrice };
