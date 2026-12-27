const scenarios = {
  early: ['REJECTED', 'Block time 109. The vault still holds all 40 units.'],
  ready: ['PAID', 'Block time 110. The beneficiary receives 40 units and the vault is empty.'],
};

const controls = document.querySelectorAll('[data-claim]');
const result = document.querySelector('#claim-result');
const detail = document.querySelector('#claim-detail');
for (const button of controls) {
  button.addEventListener('click', () => {
    const scenario = button.dataset.claim;
    for (const control of controls) {
      control.setAttribute('aria-pressed', String(control === button));
    }
    [result.textContent, detail.textContent] = scenarios[scenario];
    result.parentElement.dataset.scenario = scenario;
  });
}
