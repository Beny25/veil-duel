import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

// BSC testnet (chain 97) official confidential token: cUSDCMock (ERC-7984).
// NOT cUSDT — no official cUSDT wrapper exists on BSC testnet yet.
const C_USDC_MOCK_BSC_TESTNET = '0xbD875FBC6048461f703691793049Da082CeF9e78';

export default buildModule('SealedStakeDuelProofModule', (m) => {
  const token = m.getParameter('token', C_USDC_MOCK_BSC_TESTNET);
  const duel = m.contract('SealedStakeDuelProof', [token]);

  return { duel };
});
