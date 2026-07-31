export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  // Retrieve Supabase credentials strictly from environment variables (Vercel / GitHub Secrets)
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({ 
      error: 'Missing environment variables. Please set SUPABASE_URL and SUPABASE_KEY in Vercel environment settings.' 
    });
  }

  try {
    let allLeads = [];
    let start = 0;
    const pageSize = 1000;

    // SELECT ONLY main_category, latitude, longitude (DO NOT SELECT email, phone, address, name, place_id)
    while (true) {
      const response = await fetch(
        `${SUPABASE_URL}/rest/v1/leads?select=main_category,latitude,longitude&offset=${start}&limit=${pageSize}`,
        {
          headers: {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`
          }
        }
      );

      if (!response.ok) {
        throw new Error(`Supabase API responded with status ${response.status}`);
      }

      const data = await response.json();
      allLeads = allLeads.concat(data);
      if (data.length < pageSize) break;
      start += pageSize;
    }

    let totalCount = allLeads.length;
    let geocodedCount = 0;
    const pins = [];

    for (const lead of allLeads) {
      const lat = parseFloat(lead.latitude);
      const lng = parseFloat(lead.longitude);

      if (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0) {
        geocodedCount++;
        pins.push({
          lat: Math.round(lat * 10000) / 10000,
          lng: Math.round(lng * 10000) / 10000,
          cat: lead.main_category || 'Commercial Entity'
        });
      }
    }

    // Cache at Edge for 60 seconds
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');

    // ONLY RETURN total, geocoded count, and pin coordinates (NO email, NO phone, NO address)
    return res.status(200).json({
      total: totalCount,
      geocoded: geocodedCount,
      pins: pins
    });

  } catch (err) {
    return res.status(500).json({ error: 'Serverless execution error: ' + err.message });
  }
}
