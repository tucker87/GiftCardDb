import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';

const BALANCE_CHECK_URL = 'https://wbiprod.storedvalue.com/wbir/clients/dominos';

const launchBrowser = async () => {
   const context = await chromium.launchPersistentContext(
      path.join(os.homedir(), '.config/google-chrome/Default'),
      {
         headless: false,
         channel: 'chrome',
         args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
         viewport: null,
      }
   );
   context.setDefaultTimeout(300000);
   const page = context.pages()[0] || await context.newPage();
   return { browser: context, page };
};

export const scrapeGiftCard = async (page, url, isFirst) => {
   await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });

   if (isFirst) {
      await page.waitForTimeout(10000);
      try { await page.waitForLoadState('networkidle', { timeout: 10000 }); } catch (e) { }
   }

   for (let i = 0; i < 30; i++) {
      await page.waitForTimeout(500);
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
   await page.goto(BALANCE_CHECK_URL, { waitUntil: 'networkidle', timeout: 60000 });

   // Fill in card number and pin
   await page.waitForSelector('#cardNo', { timeout: 15000 });
   await page.fill('#cardNo', cardNumber.replace(/\s/g, ''));
   await page.fill('#pin', pin);

   // Wait for user to solve captcha and click submit
   console.log('  Solve the captcha and click Submit...');

   // Wait for the balance value to appear
   const balanceEl = await page.waitForSelector('.card-bal-val', { timeout: 300000 });
   const text = await balanceEl.innerText();
   return text.replace('$', '').trim();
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
      if (!browser.isConnected()) {
         console.log('Browser closed — stopping.');
         return;
      }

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
         if (!browser.isConnected()) {
            console.log('  Browser closed — stopping.');
            return;
         }
         console.log(`  Error: ${err.message}`);
      }
   }

   if (browser.isConnected()) await browser.close();
};
