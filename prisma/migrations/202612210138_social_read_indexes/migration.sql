-- BE-02: read paths for "my join requests" and "my former ledgers" (own balances across ledgers).
CREATE INDEX "SocialJoinRequest_requester_idx" ON "SocialJoinRequest" ("requesterUserId", "id");
CREATE INDEX "SocialSettlement_payer_idx" ON "SocialSettlement" ("payerUserId");
CREATE INDEX "SocialSettlement_payee_idx" ON "SocialSettlement" ("payeeUserId");
CREATE INDEX "SocialExpenseRevision_payer_idx" ON "SocialExpenseRevision" ("payerUserId");
