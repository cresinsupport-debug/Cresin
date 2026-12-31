require("dotenv").config();
const bcrypt = require("bcryptjs");
const { db, id } = require("./db");

const DEMO_ARTISTS = [
  { name: "Aisha Mehta", city: "Pune", service: "Varmala Preservation", category: "Varmala Preservation", price: 4999, image: "/images/artist1.jpg", advance: 50, delivery: 199 },
  { name: "Rohan Kapoor", city: "Jaipur", service: "Resin Name Plate", category: "Name Plates", price: 1499, image: "/images/artist2.jpg", advance: 50, delivery: 149 },
  { name: "Sneha Iyer", city: "Bengaluru", service: "Resin Photo Frame", category: "Photo Frames", price: 1899, image: "/images/artist3.jpg", advance: 40, delivery: 149 },
  { name: "Ananya Sharma", city: "Bhopal", service: "Baby Keepsake Frame", category: "Baby Keepsake", price: 2499, image: "/images/artist4.jpg", advance: 50, delivery: 99 },
  { name: "Kavita Rao", city: "Indore", service: "Ring Platter", category: "Ring Platter", price: 1299, image: "/images/artist5.jpg", advance: 50, delivery: 129 },
  { name: "Arjun Patel", city: "Ahmedabad", service: "Resin Coasters Set of 4", category: "Coasters & Sets", price: 699, image: "/images/artist6.jpg", advance: 100, delivery: 99 },
];

async function seed() {
  const adminEmail = process.env.ADMIN_EMAIL || "admin@cresin.local";
  const adminPassword = process.env.ADMIN_PASSWORD || "Admin@12345";
  if (!db.prepare("SELECT id FROM users WHERE email = ?").get(adminEmail)) {
    db.prepare("INSERT INTO users (id, name, email, password_hash, role) VALUES (?, ?, ?, ?, 'ADMIN')")
      .run(id(), "Platform Admin", adminEmail, await bcrypt.hash(adminPassword, 12));
  }
  console.log(`Admin ready: ${adminEmail} / ${adminPassword} (change after first login)`);

  for (const [index, demo] of DEMO_ARTISTS.entries()) {
    const email = `demo.artist${index + 1}@cresin.local`;
    if (db.prepare("SELECT id FROM users WHERE email = ?").get(email)) continue;
    const userId = id();
    const artistId = id();
    db.prepare("INSERT INTO users (id, name, email, password_hash, role) VALUES (?, ?, ?, ?, 'ARTIST')")
      .run(userId, demo.name, email, await bcrypt.hash("Artist@12345", 12));
    db.prepare(`INSERT INTO artist_profiles
      (id, user_id, display_name, slug, city, bio, image_url, is_demo, approval_status, is_approved, is_visible,
       is_featured, advance_percent, delivery_charge_paise, commission_terms_accepted)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'APPROVED', 1, 1, ?, ?, ?, 1)`)
      .run(artistId, userId, demo.name,
        demo.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), demo.city,
        `Demo artist profile for ${demo.category.toLowerCase()}. Replace with a real artist from the admin panel.`,
        demo.image, index < 3 ? 1 : 0, demo.advance, demo.delivery * 100);
    db.prepare(`INSERT INTO services (id, artist_id, name, category, description, base_price_paise, image_url)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id(), artistId, demo.service, demo.category,
        `Handmade ${demo.service.toLowerCase()}, made to order with clear pricing.`,
        demo.price * 100, demo.image);
    db.prepare(`INSERT INTO products (id, artist_id, name, category, description, price_paise, image_url)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id(), artistId, demo.service, demo.category,
        "Sample listing. Real artists add their own products from their dashboard.",
        demo.price * 100, demo.image);
    console.log(`Demo artist ready: ${demo.name} (${email} / Artist@12345)`);
  }
}

if (require.main === module) seed().catch((e) => { console.error(e); process.exit(1); });
module.exports = { seed };
