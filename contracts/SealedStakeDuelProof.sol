// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint64, externalEuint8, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Minimal ERC-7984 surface used by Sealed-Stake Duel (token-agnostic).
/// @notice On BSC testnet the official confidential token is cUSDCMock
///         (0xbD875FBC6048461f703691793049Da082CeF9e78), NOT cUSDT.
///         This interface matches the ERC-7984 operator/transfer surface so the
///         duel contract works against cUSDCMock or any ERC-7984 token.
/// @dev OpenZeppelin confidential-contracts (latest 0.5.3 / 0.6.0-rc.0) still
///      pins fhevm-solidity 0.11.1, which conflicts with this template's
///      fhevm-solidity ^0.14.9, so Stage 0 uses this minimal interface + mock.
interface IERC7984Minimal {
    function confidentialBalanceOf(address account) external view returns (euint64);
    function isOperator(address holder, address spender) external view returns (bool);
    function setOperator(address operator, uint48 until) external;
    function confidentialTransfer(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external
        returns (euint64 transferred);
    function confidentialTransferFrom(
        address from,
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred);
    function confidentialTransferFrom(address from, address to, euint64 amount)
        external
        returns (euint64 transferred);
}

/// @title Mock ERC-7984 confidential token for LOCAL Stage 0 tests only.
/// @notice NOT cUSDCMock and NOT for production: permissionless encrypted mint,
///         capped transfers (insufficient balance moves 0, ERC-7984 style).
contract MockConfidentialToken is ZamaMultiChainConfig, IERC7984Minimal {
    mapping(address => euint64) private _balances;
    mapping(address => mapping(address => uint48)) private _operators;

    event OperatorSet(address indexed holder, address indexed operator, uint48 until);
    event ConfidentialTransfer(address indexed from, address indexed to, euint64 amount);

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function isOperator(address holder, address spender) public view returns (bool) {
        return holder == spender || _operators[holder][spender] >= uint48(block.timestamp);
    }

    function setOperator(address operator, uint48 until) external {
        _operators[msg.sender][operator] = until;
        emit OperatorSet(msg.sender, operator, until);
    }

    /// @notice Test-only encrypted mint.
    function mint(externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64) {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        _balances[msg.sender] = FHE.add(_balances[msg.sender], amount);
        FHE.allowThis(_balances[msg.sender]);
        FHE.allow(_balances[msg.sender], msg.sender);
        return amount;
    }

    function confidentialTransfer(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external
        returns (euint64 transferred)
    {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        return _transfer(msg.sender, to, amount);
    }

    function confidentialTransferFrom(
        address from,
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred) {
        require(isOperator(from, msg.sender), "not operator");
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        return _transfer(from, to, amount);
    }

    function confidentialTransferFrom(address from, address to, euint64 amount)
        external
        returns (euint64 transferred)
    {
        require(isOperator(from, msg.sender), "not operator");
        require(FHE.isAllowed(amount, msg.sender), "amount not allowed");
        return _transfer(from, to, amount);
    }

    function _transfer(address from, address to, euint64 amount) internal returns (euint64 transferred) {
        // ERC-7984 style: cap silently instead of reverting on insufficient balance.
        ebool enough = FHE.le(amount, _balances[from]);
        transferred = FHE.select(enough, amount, FHE.asEuint64(0));
        _balances[from] = FHE.sub(_balances[from], transferred);
        _balances[to] = FHE.add(_balances[to], transferred);
        FHE.allowThis(_balances[from]);
        FHE.allow(_balances[from], from);
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
        FHE.allowTransient(transferred, msg.sender);
        emit ConfidentialTransfer(from, to, transferred);
    }
}

/// @title Sealed-Stake Duel — Stage 0 proof only (not the full game).
/// @notice Proves the three Stage 0 mechanics in one contract:
///         1. encrypted stance handle -> makePubliclyDecryptable (result only),
///         2. finalize(cleartext, proof) verified by FHE.checkSignatures,
///         3. anti-replay via one-shot `finalized` flag,
///         plus an ERC-7984 confidential stake pull via operator
///         (confidentialTransferFrom with encrypted amount).
/// @dev Full game (3 full rounds, stance comparison, payout) is Stage 1+.
contract SealedStakeDuelProof is ZamaMultiChainConfig {
    IERC7984Minimal public immutable token;
    address public immutable player;

    euint8 private _result; // e.g. winner code 0/1, sealed until reveal
    euint64 private _stakePulled;
    bool public revealed;
    bool public finalized;
    uint8 public finalResult;

    event StakePulled(address indexed from, euint64 transferred);
    event ResultRevealed(euint8 resultHandle);
    event DuelFinalized(uint8 result);

    constructor(address token_) {
        token = IERC7984Minimal(token_);
        player = msg.sender;
    }

    /// @notice Pull an encrypted stake from the player. Player must first
    ///         setOperator(this, until) on the token (ERC-7984, no allowance).
    /// @dev Client must encrypt the amount for (token, address(this)): the
    ///      token's FHE.fromExternal sees this contract as msg.sender, so an
    ///      input bound to the player EOA reverts InvalidSigner.
    function pullStake(externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64) {
        require(msg.sender == player, "only player");
        euint64 transferred = token.confidentialTransferFrom(player, address(this), encryptedAmount, inputProof);
        _stakePulled = transferred;
        FHE.allowThis(_stakePulled);
        FHE.allow(_stakePulled, player);
        emit StakePulled(player, transferred);
        return transferred;
    }

    function stakePulled() external view returns (euint64) {
        return _stakePulled;
    }

    /// @notice Seal a result handle, then make ONLY that handle publicly
    ///         decryptable. Irreversible by design (Zama v0.14).
    function sealAndRevealResult(externalEuint8 encryptedResult, bytes calldata inputProof) external {
        require(msg.sender == player, "only player");
        require(!revealed, "already revealed");
        _result = FHE.fromExternal(encryptedResult, inputProof);
        FHE.allowThis(_result);
        FHE.makePubliclyDecryptable(_result);
        revealed = true;
        emit ResultRevealed(_result);
    }

    function resultHandle() external view returns (euint8) {
        return _result;
    }

    /// @notice Step 3 of public decryption: verify KMS signatures BEFORE
    ///         trusting cleartext; one-shot flag blocks replay.
    function finalizeDuel(uint8 clearResult, bytes calldata decryptionProof) external {
        require(revealed, "not revealed");
        require(!finalized, "already finalized");
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = euint8.unwrap(_result);
        FHE.checkSignatures(handles, abi.encode(clearResult), decryptionProof);
        finalized = true;
        finalResult = clearResult;
        emit DuelFinalized(clearResult);
    }
}
