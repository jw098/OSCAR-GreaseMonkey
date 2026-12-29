// ==UserScript==
// @name         OSCAR Rx: pediatric antibiotic form warning
// @namespace    oscar-rx-peds-antibiotics
// @version      3.1
// @description  Warns when a patient under 10 is prescribed a common oral antibiotic that is not a liquid, or ciprofloxacin/doxycycline below a set age
// @match        https://carefiniti.kai-oscar.com/oscar/oscarRx/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

// @ts-check
// ^ Editors such as VS Code check this file against the JSDoc types below.

/**
 * An antibiotic that should be a liquid for young children.
 * @typedef {Object} Antibiotic
 * @property {string} label - Name shown in the popup
 * @property {string} atc - ATC drug code
 * @property {RegExp} name - Pattern matched against the drug name
 */

/**
 * A drug to question below a certain age, whatever its form.
 * @typedef {Object} AgeCaution
 * @property {string} label - Short drug name, for reference only
 * @property {string} atc - ATC drug code
 * @property {RegExp} name - Pattern matched against the drug name
 * @property {number} under - Warn if the patient is younger than this, in years
 * @property {string} why - Reason shown in the popup
 */

(function () {
  'use strict';

  const AGE_LIMIT = 10; // liquid-form warning: warn when age is below this

  // Antibiotics to check: matched by drug name OR by ATC code. Add or remove
  // lines as needed. The first match is used, so amox-clav is above amoxicillin.
  /** @type {Antibiotic[]} */
  const ANTIBIOTICS = [
    { label: 'amoxicillin-clavulanate', atc: 'J01CR02', name: /clavulin|clavulan|\bclav\b|augmentin/i },
    { label: 'amoxicillin',             atc: 'J01CA04', name: /amoxi/i },
    { label: 'penicillin V',            atc: 'J01CE02', name: /penicillin[\s-]*v\b|\bpen[\s-]*v(k|ee)?\b/i },
    { label: 'cloxacillin',             atc: 'J01CF02', name: /cloxacillin/i },
    { label: 'cephalexin (Keflex)',     atc: 'J01DB01', name: /cephalexin|cefalexin|keflex/i },
    { label: 'cefuroxime (Ceftin)',     atc: 'J01DC02', name: /cefuroxime|ceftin/i },
    { label: 'cefprozil (Cefzil)',      atc: 'J01DC10', name: /cefprozil|cefzil/i },
    { label: 'cefixime (Suprax)',       atc: 'J01DD08', name: /cefixime|suprax/i },
    { label: 'azithromycin',            atc: 'J01FA10', name: /azithro|zithromax/i },
    { label: 'clarithromycin',          atc: 'J01FA09', name: /clarithro|biaxin/i },
    { label: 'erythromycin',            atc: 'J01FA01', name: /erythro/i },
    { label: 'clindamycin',             atc: 'J01FF01', name: /clindamycin|dalacin/i },
    { label: 'TMP-SMX (Septra)',        atc: 'J01EE01', name: /sulfamethoxazole|septra|bactrim|sulfatrim/i },
  ];

  // Separate warning: drugs to question below a certain age, whatever the form
  // (tablet, liquid or IV). Each has its own age limit.
  /** @type {AgeCaution[]} */
  const AGE_CAUTIONS = [
    { label: 'ciprofloxacin', atc: 'J01MA02', name: /cipro(?!dex|\s*hc\b)/i, under: 18,
      why: 'Fluoroquinolone: risk of joint/cartilage and tendon effects. Usually reserved for specific indications in children.' },
    { label: 'doxycycline', atc: 'J01AA02', name: /doxy(?!lamine)|vibramycin|vibra-?tab/i, under: 8,
      why: 'Tetracycline class: risk of permanent tooth discolouration. Short courses may be acceptable for some indications.' },
  ];

  // Oral liquids, including a strength written per volume such as "250 MG/5ML".
  const LIQUID = /susp|solution|\bsoln?\b|liquid|syrup|elixir|granules|powder|\/\s*[\d.]*\s*ml\b/i;

  // Creams, eye/ear drops etc.: neither warning applies.
  const TOPICAL = /%|\b(eye|ear|ophthalmic|ophth|otic|drops?|cream|ointment|gel|lotion|topical|vaginal)\b/i;

  // Injections: the liquid-form warning doesn't apply.
  const INJECTION = /\b(vial|syringe|inj\w*|intravenous|intramuscular|iv|im)\b/i;

  // Pending prescriptions are inserted into #rxText, one <fieldset id="set_NNN"> each.
  const rxTextOrNull = document.getElementById('rxText');
  if (!rxTextOrNull) return; // some other oscarRx page
  const rxText = rxTextOrNull;

  /**
   * Reads the patient's age from the page header ("Age: 50").
   * @returns {number | null} Age in years, or null if it can't be read
   */
  function getAge() {
    for (const b of document.querySelectorAll('b')) {
      if (b.textContent.trim() !== 'Age:') continue;
      const text = (b.nextSibling && b.nextSibling.textContent) || '';
      const m = text.match(/(\d+(?:\.\d+)?)\s*([a-z]*)/i);
      if (!m) return null;
      const n = parseFloat(m[1]);
      const unit = m[2].toLowerCase();
      if (/^m/.test(unit)) return n / 12;
      if (/^w/.test(unit)) return n / 52;
      if (/^d/.test(unit)) return n / 365;
      return n;
    }
    return null;
  }

  /**
   * Reads the "Drug Form:" value of one pending prescription. Only this part of
   * the box is read, because the Rx Status dropdown contains "Suspended", which
   * would look like "susp".
   * @param {Element} box - The prescription's fieldset
   * @returns {string} The drug form, or '' if not found
   */
  function getDrugForm(box) {
    /** @type {HTMLSelectElement | null} */
    const select = box.querySelector('select[name^="drugForm"]');
    if (select) {
      const opt = select.options[select.selectedIndex];
      return opt ? opt.text : '';
    }
    const m = box.textContent.match(/Drug Form:\s*([^\n]*)/i);
    return m ? m[1].trim() : '';
  }

  /**
   * Drugs already warned about, so each warns once, not on every page update.
   * @type {Set<string>}
   */
  const warned = new Set();

  /**
   * Checks every pending prescription and shows a popup for any new problems.
   * @returns {void}
   */
  function check() {
    const age = getAge();
    /** @param {number} limit - Age in years */
    const tooYoung = (limit) => age === null || age < limit; // unreadable age: warn anyway
    const ageText = age === null
      ? 'Could not read the patient\'s age. Please check it.'
      : 'Patient age: ' + (age < 2 ? 'under 2' : Math.floor(age));
    /** @type {string[]} */
    const notLiquid = [];
    /** @type {string[]} */
    const ageCautions = [];

    for (const box of rxText.querySelectorAll('fieldset[id^="set_"]')) {
      /** @type {HTMLInputElement | null} */
      const nameInput = box.querySelector('input[id^="drugName_"]');
      if (!nameInput) continue;
      const name = nameInput.value.trim();
      /** @type {HTMLInputElement | null} */
      const atc = box.querySelector('input[name="atcCode"]');
      const atcCode = atc ? atc.value.trim() : '';
      const nameAndForm = name + ' ' + getDrugForm(box);
      if (TOPICAL.test(nameAndForm)) continue;

      /** @param {Antibiotic | AgeCaution} d */
      const matches = (d) => d.name.test(name) || d.atc === atcCode;
      const needsLiquid = ANTIBIOTICS.find(matches);
      const caution = AGE_CAUTIONS.find(matches);
      const warnForm = needsLiquid && tooYoung(AGE_LIMIT) &&
        !LIQUID.test(nameAndForm) && !INJECTION.test(nameAndForm);
      const warnAge = caution && tooYoung(caution.under);
      if (!warnForm && !warnAge) continue;

      const key = box.id + '|' + name;
      if (warned.has(key)) continue;
      warned.add(key);
      if (warnForm) notLiquid.push('- ' + name + '  [' + needsLiquid.label + ']');
      if (warnAge) {
        ageCautions.push('- ' + name + '\n  Caution under ' + caution.under + ' years. ' + caution.why);
      }
    }

    if (notLiquid.length) {
      alert('WARNING: antibiotic is NOT a liquid / suspension\n\n' + ageText +
        ' (warning applies under ' + AGE_LIMIT + ')\n\nSelected:\n' + notLiquid.join('\n') +
        '\n\nConsider a suspension (SUSP) instead.');
    }
    if (ageCautions.length) {
      alert('WARNING: antibiotic may not be appropriate at this age\n\n' + ageText +
        '\n\nSelected:\n' + ageCautions.join('\n\n') +
        '\n\nConfirm the indication or consider an alternative.');
    }
  }

  /** @type {number | undefined} */
  let timer;
  /**
   * Runs check() after a brief wait, so the page finishes inserting the drug
   * before the popup blocks it.
   * @returns {void}
   */
  function scheduleCheck() {
    clearTimeout(timer);
    timer = setTimeout(check, 200);
  }

  new MutationObserver(scheduleCheck).observe(rxText, { childList: true, subtree: true });
  rxText.addEventListener('change', scheduleCheck); // edited name or form
  scheduleCheck();                                  // drugs already pending on load
})();
