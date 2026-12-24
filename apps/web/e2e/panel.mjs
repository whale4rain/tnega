/**
 * Side-panel tabs open on demand (docs/design/app.md, "Side panel"): select a tool's tab when it is
 * open, otherwise open it from the `+` menu after the tabs.
 */
export async function openPanelTab(page, name, scope = page) {
  const tab = scope.getByRole('tab', { name, exact: true })
  if (await tab.count()) return tab.first().click()
  await scope.getByRole('button', { name: 'Open a tab' }).first().click()
  await page.getByRole('menuitem', { name: new RegExp(`^${name}`) }).click()
}
