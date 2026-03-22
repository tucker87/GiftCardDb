import puppeteer from 'puppeteer';

const BALANCE_CHECK_URL = 'https://wbiprod.storedvalue.com/wbir/clients/dominos';

const launchBrowser = async () => {
   const browser = await puppeteer.launch({
      headless: false,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
   });
   const page = await browser.newPage();
   await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
   await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
   });
   return { browser, page };
};

export const scrapeGiftCard = async (page, url, isFirst) => {
   await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });

   if (isFirst) {
      await new Promise(r => setTimeout(r, 10000));
      try { await page.waitForNetworkIdle({ timeout: 10000 }); } catch (e) { }
   }

   for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500));
      try {
         const text = await page.evaluate(() => document.body.innerText);
         const cardMatch = text.match(/Card\s*#:\s*([\d\s]+)/i);
         if (cardMatch) {
            const pinMatch = text.match(/PIN:\s*(\d+)/i);
            const amountMatch = text.match(/\$(\d+\.\d{2})/);
            return {
               cardNumber: cardMatch[1].trim(),
               pin: pinMatch ? pinMatch[1] : null,
               amount: amountMatch ? amountMatch[1] : null,
            };
         }
      } catch (e) { }
   }

   return null;
};

export const scrapeNewCards = async (toScrape) => {
   const { browser, page } = await launchBrowser();
   const results = [];

   for (let i = 0; i < toScrape.length; i++) {
      const item = toScrape[i];
      console.log(`Scraping: ${item.subject}`);
      try {
         const card = await scrapeGiftCard(page, item.eGiftUrl, i === 0);
         if (card) {
            results.push({ ...item, ...card });
            console.log(`  Card: ${card.cardNumber} | PIN: ${card.pin} | $${card.amount}`);
         } else {
            console.log(`  Could not parse card details`);
         }
      } catch (err) {
         console.log(`  Error: ${err.message}`);
      }
   }

   await browser.close();
   return results;
};

export const checkBalance = async (page, cardNumber, pin) => {
   await page.goto(BALANCE_CHECK_URL, { waitUntil: 'networkidle2', timeout: 60000 });

   // Fill in card number and pin
   await page.waitForSelector('#cardNo', { timeout: 15000 });
   const cardInput = await page.$('#cardNo');
   const pinInput = await page.$('#pin');

   if (!cardInput || !pinInput) {
      throw new Error('Could not find card/pin inputs on balance check page');
   }

   await cardInput.click({ clickCount: 3 });
   await cardInput.type(cardNumber.replace(/\s/g, ''));
   await pinInput.click({ clickCount: 3 });
   await pinInput.type(pin);

   // Submit the form
   const submitBtn = await page.$('button[type="submit"]');
   await submitBtn.click();

   await page.waitForNetworkIdle({ timeout: 15000 }).catch(() => { });

   // Extract balance from result
   for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 500));
      const balanceElement = await page.$(".card-bal-val")
      return balanceElement.innerText
   }

   return null;
};

export const updateBalances = async (cards, saveCards) => {
   const cardsToCheck = cards.filter(c => c.pin && parseFloat(c.amount) > 0);

   if (cardsToCheck.length === 0) {
      console.log('No cards with non-zero balances to check.');
      return;
   }

   console.log(`\nChecking balance on ${cardsToCheck.length} cards...\n`);

   const { browser, page } = await launchBrowser();

   for (const card of cardsToCheck) {
      console.log(`Checking balance: ${card.cardNumber}`);
      try {
         const balance = await checkBalance(page, card.cardNumber, card.pin);
         if (balance !== null) {
            const old = card.amount;
            card.amount = balance;
            card.lastChecked = new Date().toISOString();
            saveCards(cards);
            console.log(`  Balance: $${old} -> $${balance}`);
         } else {
            console.log(`  Could not retrieve balance`);
         }
      } catch (err) {
         console.log(`  Error: ${err.message}`);
      }
   }

   await browser.close();
};
