# MMS training checklist

Practise on the test system. Names in **bold** are the words on the screen.

## Data Entry

- [ ] On Daily Activity, **Add Materials** opens Edit Job Card, Materials tab. Search a material or use **Browse**, enter the quantity, save. Saving only adds the line: it does not order or issue anything.
- [ ] Use **Process Materials** to issue what is in stock. It never records a delivery.
- [ ] If stock is short, use **Request Materials for This Job**. The missing quantity is already filled in. Wait for the Manager's approval.
- [ ] When the goods arrive, open that request and use **Receive Materials**. Record each delivery once.
- [ ] "Not shown" beside a price means your account cannot see it. It does not mean the price is missing.
- [ ] If the Manager returned the Job Card, read the remarks, correct it, then **Submit for Closure Again**.
- [ ] If a receipt, unit, opening quantity or issue is wrong, stop and tell the Super Admin. Never enter a false receipt or issue to fix a balance.

## Manager

- [ ] Approve a shortage request before the goods are received. Approval adds no stock.
- [ ] Use **Return Request for Correction** when a request is wrong and nothing has been received or issued. Write the reason.
- [ ] In Closure Review, check what changed since the last submission, the materials and the prices. Then approve, or use **Return for Correction**.
- [ ] Use **Verify Price** on a priced request that is waiting, before it is received.
- [ ] Stock mistakes go to the Super Admin. The Manager does not see **Correct Inventory** or **Delete Material**.

## Super Admin

Open Inventory Control, find the material, press **View**.

- [ ] **Edit Material**: name, Item Code, category, part number, location, minimum stock and reorder quantity. The name and unit are locked once there is history.
- [ ] **Correct Inventory**: choose what is wrong, press **Check Result**, read Before and after, write the reason, press **Save Correction**.
  - **Undo Mistaken Receipt**: a delivery entered twice or never arrived. Check the delivery note first. A missing cost does not show which receipt is wrong.
  - **Correct Unit**: say whether the numbers were already in the new unit, or must be converted.
  - **Correct Opening Stock**: also for quantities imported from Excel. 0 reverses the record.
  - **Combine Duplicate Materials**: only after checking that both are the same physical item. Keep the record with the correct Item Code. Combining does not undo a duplicate receipt.
- [ ] **Correct Unit Cost** and **Add Missing Cost** are in the material's details, not in Correct Inventory.
- [ ] **Delete Material**: an unused record is deleted, a zero-stock record with history is archived. A reason is required. "Correct first" means the balance is not zero: follow the **Correct Inventory** link.
- [ ] Restore an archived material from **Archived Materials**.
- [ ] MMS cannot yet record a physical count difference or undo a mistaken issue. Write down the material, quantity and Job Card. Do not enter a false receipt or issue.
