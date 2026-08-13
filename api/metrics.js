export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  // Pure environment variables - strictly no hardcoded credentials
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_KEY;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({ 
      error: 'Missing environment variables. Please set SUPABASE_URL and SUPABASE_KEY in Vercel project environment settings.' 
    });
  }

  try {
    let allLeads = [];
    let start = 0;
    const pageSize = 1000;

    // SELECT ONLY main_category, latitude, longitude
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

    // Compact optimization: Map unique categories to indices to compress response payload
    const categoriesMap = new Map();
    const categoriesList = [];

    const compactPins = [];

    for (const lead of allLeads) {
      const lat = parseFloat(lead.latitude);
      const lng = parseFloat(lead.longitude);

      if (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0) {
        geocodedCount++;
        
        const catStr = lead.main_category || 'Commercial Entity';
        let catId = categoriesMap.get(catStr);
        if (catId === undefined) {
          catId = categoriesList.length;
          categoriesMap.set(catStr, catId);
          categoriesList.push(catStr);
        }

        // Compact format: [lat, lng, categoryIndex] rounded to 4 decimal places
        compactPins.push([
          Math.round(lat * 10000) / 10000,
          Math.round(lng * 10000) / 10000,
          catId
        ]);
      }
    }

    // Cache at Edge for 60 seconds
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');

    return res.status(200).json({
      total: totalCount,
      geocoded: geocodedCount,
      categories: categoriesList,
      pins: compactPins
    });

  } catch (err) {
    return res.status(500).json({ error: 'Serverless execution error: ' + err.message });
  }
}

